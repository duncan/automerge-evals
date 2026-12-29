import Ajv from "ajv"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const root = fileURLToPath(new URL("../", import.meta.url))
export const read = (path) => JSON.parse(readFileSync(path, "utf8"))
export function readManifest(file = root + "versions.json") {
  const manifest = read(file)
  if (manifest.protocol !== 2) throw Error("unsupported manifest")
  const builds = manifest.builds || {}
  const refs = { ...manifest.adapters }
  for (const [name, build] of Object.entries(builds)) {
    if (Object.hasOwn(manifest.adapters, name)) throw Error("build repeats adapter " + name)
    if (!Object.hasOwn(manifest.adapters, build.family ?? ""))
      throw Error("build " + name + " names an unknown family " + build.family)
    refs[name] = { platforms: manifest.adapters[build.family].platforms, ...build }
  }
  if (!Object.keys(manifest.adapters).length) throw Error("manifest must declare adapters")
  return { manifest, refs }
}
export function readUpstreamBinary(file, expectedSha256) {
  if (file.split("/").some((p) => p === "" || p === "." || p === ".."))
    throw Error("invalid upstream file path " + file)
  const full = root + "fixtures/upstream/" + file
  if (!existsSync(full)) throw Error("missing upstream binary " + file)
  const buf = readFileSync(full)
  const actual = createHash("sha256").update(buf).digest("hex")
  if (actual !== expectedSha256)
    throw Error("upstream binary digest mismatch for " + file + ": expected " + expectedSha256 + ", got " + actual)
  return buf.toString("hex")
}
// The name of an implementation. Other manifests may leave out what versions.json already says.
export const labelOf = (manifest, id) =>
  manifest.adapters[id]?.label ?? read(root + "versions.json").adapters[id]?.label ?? id
const schema = read(root + "schemas/scenario.json")
const ajv = new Ajv({ strict: true })
ajv.addSchema(schema, "scenario")
export function validate(type, data) {
  const check = ajv.getSchema(type === "scenario" ? type : "scenario#/definitions/" + type)
  if (!check(data)) {
    const errors = check.errors.filter((e) => !["const", "oneOf", "anyOf"].includes(e.keyword))
    throw Error(type + " invalid: " + ajv.errorsText(errors.slice(0, 6)))
  }
}

// The lists, texts and maps that a document may hold. Like Automerge, it keeps every value that no
// later edit replaced, so a merge of concurrent values holds them all. Items of a list share one
// place, because their indices move, and are never forgotten.
class Containers {
  constructor(put = new Set(), gone = new Set()) {
    this.put = put
    this.gone = gone
  }
  copy() {
    return new Containers(new Set(this.put), new Set(this.gone))
  }
  add(other) {
    this.put = this.put.union(other.put)
    this.gone = this.gone.union(other.gone)
  }
  // A sync message can carry any part of what its sender had, so nothing is surely replaced.
  mayAdd(other = new Containers()) {
    this.put = this.put.union(other.put)
  }
  at(path) {
    let found = [null]
    for (const key of path)
      found = [...this.put].filter(
        (c) => !this.gone.has(c) && found.includes(c.parent) && c.key === (c.parent?.kind === "list" ? "item" : key),
      )
    return found
  }
  edit([action, path, value]) {
    if (!["put", "insert", "del"].includes(action)) return
    const key = path.at(-1)
    if (typeof key !== "number") for (const c of this.at(path)) this.gone.add(c)
    const kind = Object.keys(value ?? {})[0]
    if (!["list", "text", "map"].includes(kind)) return
    const parents = path.length > 1 ? this.at(path.slice(0, -1)) : [null]
    for (const parent of parents) this.put.add({ parent, key: parent?.kind === "list" ? "item" : key, kind })
  }
}

// The connections between documents. Automerge's sync protocol assumes that messages arrive once and in
// order, so a message can only be lost by reconnecting, which both sides must do.
class Connections {
  constructor() {
    this.open = new Map()
    this.met = new Set()
  }
  key(doc, peer) {
    return JSON.stringify([doc, peer].sort())
  }
  connect(doc, peer) {
    const key = this.key(doc, peer)
    const now = this.open.get(key)
    // The first side to reconnect ends the old connection for both.
    if (now && !now.sides.has(doc)) now.sides.add(doc)
    else this.open.set(key, { sides: new Set([doc]), queues: { [doc]: [], [peer]: [] } })
    this.met.add(doc + " " + peer)
  }
  get(doc, peer) {
    const now = this.open.get(this.key(doc, peer))
    if (now?.sides.size !== 2) throw Error(doc + " and " + peer + " are not connected")
    return now
  }
  send(doc, peer, { as, quiet }) {
    const { queues } = this.get(doc, peer)
    if (!quiet) queues[doc].push(as)
  }
  receive(doc, peer, { data }) {
    const next = this.get(doc, peer).queues[peer].shift()
    if (next !== data) throw Error(doc + " must receive " + (next ?? "nothing") + " from " + peer + " before " + data)
  }
  sync(doc, peer) {
    const waiting = Object.values(this.get(doc, peer).queues).flat()
    if (waiting.length) throw Error("sync leaves messages undelivered: " + waiting.join(", "))
  }
  save(doc, peer) {
    if (!this.met.has(doc + " " + peer)) throw Error(doc + " never connected to " + peer)
  }
}

// Check a scenario and return it with every capability that it needs. A scenario lists only those that
// its steps do not show, such as queue@1.
export function validateScenario(s, { migration = false } = {}) {
  validate("scenario", s)
  if (migration !== (s.category === "migration")) throw Error("migration cases require npm run migration")
  function validUnicode(value) {
    if (typeof value === "string" && !value.isWellFormed()) throw Error("unpaired surrogate")
    if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value)) {
        validUnicode(k)
        validUnicode(v)
      }
  }
  validUnicode(s)
  const docs = new Map(),
    actors = new Set(),
    names = new Map()
  const need = new Set(["core@1"])
  function parentIsList(state, ptr) {
    if (!state) return false
    const segs = ptr
      .slice(1)
      .split("/")
      .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))
    const parentSegs = segs.slice(0, -1)
    if (!parentSegs.length) return false
    let cur = { map: state }
    for (const seg of parentSegs) {
      if (cur?.map && Object.hasOwn(cur.map, seg)) cur = cur.map[seg]
      else if (cur?.list && /^(0|[1-9][0-9]*)$/.test(seg) && Number(seg) < cur.list.length)
        cur = cur.list[Number(seg)]
      else return false
    }
    return Object.hasOwn(cur, "list")
  }
  function requireName(key, kind) {
    if (names.get(key) !== kind) throw Error("missing " + kind + " " + key)
  }
  function numeric(tag, x) {
    const n = BigInt(x)
    if (n < -(2n ** 63n) || n >= (tag === "uint" ? 2n ** 64n : 2n ** 63n))
      throw Error("out of range " + tag)
    if (!Number.isSafeInteger(Number(n)) || (tag === "time" && Math.abs(Number(n)) > 8.64e15))
      need.add("numeric64@1")
  }
  // Change times are whole seconds.
  function changeTime(x) {
    const n = BigInt(x)
    if (n < -(2n ** 63n) || n >= 2n ** 63n) throw Error("out of range time")
    if (!Number.isSafeInteger(Number(n))) need.add("numeric64@1")
  }
  function checkTaggedValue(v, inList = false) {
    const [tag, x] = Object.entries(v ?? {})[0] || []
    if (["int", "uint", "time", "counter"].includes(tag)) numeric(tag, x)
    if (["uint", "f64"].includes(tag)) need.add("numeric64@1")
    if (["list", "text", "counter"].includes(tag)) need.add(tag + "@1")
    if (tag === "text" && inList) need.add("list-text@1")
    if (tag === "map") for (const child of Object.values(x)) checkTaggedValue(child, false)
    if (tag === "list") for (const child of x) checkTaggedValue(child, true)
  }
  function checkMark(v) {
    if (Object.hasOwn(v, "text")) throw Error("mark values are scalars, not text")
    checkTaggedValue(v)
  }
  function checkBlock(block) {
    for (const v of Object.values(block)) checkTaggedValue(v)
  }
  function checkAnchor({ op, doc, at, path, index, cursor, element, move, as, bytes, hex }, side) {
    if (path.some((k) => typeof k === "number")) need.add("list@1")
    if (op === "elements" || element) need.add("elements@1")
    else need.add("cursors@1")
    if (move === "before") need.add("cursor-before@1")
    if (index === "start") need.add("start-cursors@1")
    if (bytes || hex) need.add("cursor-bytes@1")
    const held = at ? snapshots.get(at) : containers.get(doc)
    if (op !== "elements" && !element && held.at(path).some((c) => c.kind === "list")) need.add("list-cursors@1")
    if (op === "cursor") cursorSides.set(as, side)
    if (element) requireName(element[0], "elements")
    if (cursor) {
      requireName(cursor, "cursor")
      // Each side can be a different implementation, so the cursor crosses as a string.
      if (cursorSides.get(cursor) !== side) need.add("cursor-exchange@1")
    }
  }
  function checkSpan({ block, marks }) {
    if (block) checkBlock(block)
    for (const v of Object.values(marks ?? {})) checkMark(v)
  }
  // What the positions in a document's text count, if not scalars, and who ignores a peer's changes.
  const units = new Map(),
    readOnly = new Set()
  const cursorSides = new Map(),
    stateSides = new Map(),
    containers = new Map(),
    snapshots = new Map(),
    connections = new Connections()
  // Every container that the saved pieces of a step may hold.
  function held({ data }) {
    if (snapshots.has(data)) return snapshots.get(data)
    const all = new Containers()
    for (const name of [data ?? []].flat()) all.mayAdd(snapshots.get(name))
    return all
  }
  // The check that shows what each document holds now, if any.
  const current = new Map()
  for (const step of s.steps) {
    const { op, doc, actor, from, side } = step
    if (side === "relay" && !migration) throw Error("relay role requires migration category")
    if (side && !migration && s.category !== "interop") throw Error("reader role requires interop category")
    if (from && !docs.has(from)) throw Error("unknown source " + from)
    if (actor) {
      if (docs.has(doc) || actors.has(actor)) throw Error("duplicate document or actor")
      docs.set(doc, side || docs.get(from) || "writer")
      actors.add(actor)
      units.set(doc, step.unit ?? units.get(from))
      if (step.unit) need.add(step.unit + "@1")
    }
    if (step.author !== undefined) need.add("authors@1")
    if (step.allowMissing) need.add("missing-changes@1")
    if (op === "rescue") need.add("rescue@1")
    if (step.message !== undefined || step.time) need.add("metadata@1")
    if (step.time) changeTime(step.time)
    if (step.expect?.metadata) {
      need.add("metadata@1")
      if (Object.values(step.expect.metadata).some((m) => m.author !== undefined)) need.add("authors@1")
    }
    if (!docs.has(doc)) throw Error("unknown document " + doc)
    if (from && (from === doc || docs.get(from) !== docs.get(doc)))
      throw Error("invalid local fork/merge")
    if (step.at || step.since) requireName(step.at || step.since, "check")
    for (const checkpoint of [step.before, step.after]) if (checkpoint) requireName(checkpoint, "check")
    if (step.patches && current.get(doc) !== step.patches)
      throw Error(step.patches + " must be a check of " + doc + " as it is before this step")
    if (step.patches && step.at) throw Error("an edit at a checkpoint cannot report patches")
    // A cluster can hold several elements, so its patches can count positions that its text doesn't show.
    if ((step.patches || op === "diff") && units.get(doc) === "grapheme") throw Error("patches cannot count graphemes")
    if (step.patches || op === "diff") need.add(op === "edit" ? "edit-patches@1" : "patches@1")
    // Reads leave the current check in place.
    if (op === "check" && !step.at) current.set(doc, step.as)
    else if (["merge", "edit", "apply", "receive", "loadIncremental", "sync"].includes(op)) current.delete(doc)
    if (op === "sync") current.delete(step.peer)
    if (step.at) need.add(op === "edit" ? "edit-at@1" : "history@1")
    if (step.same) requireName(step.same, op)
    if (["cursor", "position", "elements"].includes(op)) checkAnchor(step, docs.get(doc))
    if (["connect", "setReadOnly", "send", "receive", "saveSync", "sync"].includes(op)) {
      const { peer, state, data, as } = step
      need.add("sync@1")
      if (op === "saveSync") stateSides.set(as, docs.get(doc))
      if (!docs.has(peer) || peer === doc) throw Error("invalid peer " + peer)
      if (state) {
        requireName(state, "saveSync")
        if (stateSides.get(state) !== docs.get(doc)) throw Error("sync state " + state + " belongs to the other side")
      }
      if (step.readOnly) need.add("read-only-sync@1")
      if (op === "setReadOnly") need.add("read-only-switch@1")
      if (step.readOnly || step.value) readOnly.add(doc + " " + peer)
      else if (["connect", "setReadOnly"].includes(op)) readOnly.delete(doc + " " + peer)
      if (data) requireName(data, "send")
      if (step.smallerThan) requireName(step.smallerThan, "send")
      // A literal message comes from no document, so it is outside the connection's order.
      if (step.hex || op === "setReadOnly") connections.get(doc, peer)
      else connections[op === "saveSync" ? "save" : op](doc, peer, step)
    }
    if (step.expect?.conflicts) {
      need.add("conflicts@1")
      for (const [ptr, candidates] of Object.entries(step.expect.conflicts)) {
        const inList = parentIsList(step.expect.state, ptr)
        for (const val of Object.values(candidates)) checkTaggedValue(val, inList)
      }
    }
    if (step.expect?.conflictValues) {
      need.add("conflict-values@1")
      for (const [ptr, candidates] of Object.entries(step.expect.conflictValues)) {
        const inList = parentIsList(step.expect.state, ptr)
        for (const val of candidates) checkTaggedValue(val, inList)
      }
    }
    if (step.expect?.marks) {
      need.add("marks@1")
      for (const list of Object.values(step.expect.marks)) for (const m of list) checkMark(m.value)
    }
    if (step.expect?.spans) {
      need.add("spans@1")
      for (const list of Object.values(step.expect.spans)) list.forEach(checkSpan)
    }
    if (step.expect?.state) {
      for (const val of Object.values(step.expect.state)) checkTaggedValue(val, false)
    }
    // A document loaded from a file holds unknown containers.
    if (actor) containers.set(doc, (containers.get(from) ?? held(step))?.copy() ?? new Containers())
    else if (op === "merge") containers.get(doc).add(containers.get(from))
    else if (op === "sync") {
      const [mine, theirs] = [containers.get(doc), containers.get(step.peer)]
      const before = mine.copy()
      if (!readOnly.has(doc + " " + step.peer)) mine.add(theirs)
      if (!readOnly.has(step.peer + " " + doc)) theirs.add(before)
    } else if (op === "receive" && step.data) containers.get(doc).mayAdd(snapshots.get(step.data))
    else if (op === "apply" && snapshots.has(step.data)) containers.get(doc).add(snapshots.get(step.data))
    else if (op === "loadIncremental") containers.get(doc).mayAdd(held(step))
    if (["save", "saveIncremental", "changes", "check", "send"].includes(op)) snapshots.set(step.as, containers.get(doc).copy())
    if (op === "rejectLoad" || (op === "rescue" && step.rejects)) docs.delete(doc)
    if (["save", "load", "rejectLoad", "rescue"].includes(op)) need.add("binary@1")
    if (["changes", "apply"].includes(op)) need.add("changes@1")
    if (["load", "rejectLoad", "rescue", "loadIncremental"].includes(op) && step.data) {
      const kinds = [step.data].flat().map((name) => names.get(name))
      if (!kinds.every((kind) => ["save", "saveIncremental"].includes(kind))) throw Error("missing saved bytes " + step.data)
      if (op !== "load" || step.drop || kinds.length > 1 || kinds[0] !== "save") need.add("incremental@1")
    }
    if (op === "saveIncremental" || op === "loadIncremental") need.add("incremental@1")
    if (op === "load" && step.file) readUpstreamBinary(step.file, step.sha256)
    if (["rejectLoad", "rescue"].includes(op) && step.file) readUpstreamBinary(step.file, step.sha256)
    if (op === "apply" && !step.hex) requireName(step.data, "changes")
    if (step.as) {
      if (names.has(step.as)) throw Error("duplicate binding " + step.as)
      names.set(step.as, op)
    }
    // An edit at a checkpoint follows its paths through the document as it was then.
    const seen = step.do && step.at ? snapshots.get(step.at).copy() : containers.get(doc)
    for (const mutation of step.do || []) {
      const [action, path, v] = mutation
      const [tag, x] = Object.entries(v ?? {})[0] || []
      if (["put", "insert"].includes(action) && seen.at(path.slice(0, -1)).some((c) => c?.kind === "text"))
        need.add("text-elements@1")
      if (!step.rejects) seen.edit(mutation)
      if (action === "insert" && typeof path.at(-1) !== "number")
        throw Error("insert needs an index")
      if (action === "inc") numeric("counter", v)
      if (["int", "uint", "time", "counter"].includes(tag)) numeric(tag, x)
      if (["uint", "f64"].includes(tag)) need.add("numeric64@1")
      if (["list", "text", "counter"].includes(tag)) need.add(tag + "@1")
      if (tag === "text" && typeof path.at(-1) === "number") need.add("list-text@1")
      if (action === "splice") need.add("text@1")
      if (action === "inc") need.add("counter@1")
      if (["mark", "unmark"].includes(action)) need.add("text@1").add("marks@1")
      if (["splitBlock", "replaceBlock", "joinBlock", "updateSpans"].includes(action)) need.add("text@1").add("spans@1")
      if (action === "mark") checkMark(mutation[5])
      if (action === "replaceBlock") need.add("replace-block@1")
      if (["splitBlock", "replaceBlock"].includes(action)) checkBlock(mutation[3])
      if (action === "updateSpans") v.forEach(checkSpan)
      if (path.some((x) => typeof x === "number")) need.add("list@1")
    }
    if (step.at && step.do && !step.rejects) containers.get(doc).add(seen)
  }
  if (migration && new Set(docs.values()).size !== 3) throw Error("migration needs writer, relay and reader documents")
  if (migration && (s.fixture || s.xfail || s.skip)) throw Error("migration does not accept fixture, xfail or skip")
  if (s.fixture && s.category === "interop") throw Error("fixture requires a single writer")
  if (s.fixture) {
    need.add("binary@1")
    need.add("changes@1")
  }
  if (s.fixture && !docs.has(s.fixture)) throw Error("missing fixture document")
  if (!s.steps.some((x) => x.expect !== undefined || x.same || x.patches || x.op === "diff")) throw Error("missing assertion")
  const { requires = [], steps, ...rest } = s
  return { ...rest, requires: [...need.union(new Set(requires))].sort(), steps }
}

// The scenario as a file should hold it, listing only the capabilities that its steps do not show.
export function compact({ requires, ...rest }) {
  const derived = validateScenario(rest).requires
  const hidden = requires.filter((c) => !derived.includes(c))
  const { steps, ...head } = rest
  return { ...head, ...(hidden.length && { requires: hidden }), steps }
}
