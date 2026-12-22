import Ajv from "ajv"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const root = fileURLToPath(new URL("../", import.meta.url))
export const read = (path) => JSON.parse(readFileSync(path, "utf8"))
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

// Check a scenario and return it with every capability that it needs. A scenario lists only those that
// its steps do not show, such as queue@1.
export function validateScenario(s) {
  validate("scenario", s)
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
  function checkAnchor({ op, path, cursor, element, move, as }, side) {
    if (path.some((k) => typeof k === "number")) need.add("list@1")
    if (op === "elements" || element) need.add("elements@1")
    else need.add("cursors@1")
    if (move === "before") need.add("cursor-before@1")
    if (op !== "elements" && !element && lists.has(JSON.stringify(path))) need.add("list-cursors@1")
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
  const cursorSides = new Map(),
    lists = new Set()
  for (const step of s.steps) {
    const { op, doc, actor, from, side } = step
    if (side && s.category !== "interop") throw Error("reader role requires interop category")
    if (from && !docs.has(from)) throw Error("unknown source " + from)
    if (actor) {
      if (docs.has(doc) || actors.has(actor)) throw Error("duplicate document or actor")
      docs.set(doc, side || docs.get(from) || "writer")
      actors.add(actor)
    }
    if (!docs.has(doc)) throw Error("unknown document " + doc)
    if (from && (from === doc || docs.get(from) !== docs.get(doc)))
      throw Error("invalid local fork/merge")
    if (step.at || step.since) requireName(step.at || step.since, "check")
    if (step.at) need.add("history@1")
    if (step.same) requireName(step.same, op)
    if (["cursor", "position", "elements"].includes(op)) checkAnchor(step, docs.get(doc))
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
    if (op === "rejectLoad") docs.delete(doc)
    if (["save", "load", "rejectLoad"].includes(op)) need.add("binary@1")
    if (["changes", "apply"].includes(op)) need.add("changes@1")
    if (op === "load") {
      if (step.data) requireName(step.data, "save")
      else readUpstreamBinary(step.file, step.sha256)
    }
    if (op === "rejectLoad" && step.file) readUpstreamBinary(step.file, step.sha256)
    if (op === "apply") requireName(step.data, "changes")
    if (step.as) {
      if (names.has(step.as)) throw Error("duplicate binding " + step.as)
      names.set(step.as, op)
    }
    for (const mutation of step.do || []) {
      const [action, path, v] = mutation
      const [tag, x] = Object.entries(v ?? {})[0] || []
      if (action === "insert" && typeof path.at(-1) !== "number")
        throw Error("insert needs an index")
      if (action === "inc") numeric("counter", v)
      if (["int", "uint", "time", "counter"].includes(tag)) numeric(tag, x)
      if (["uint", "f64"].includes(tag)) need.add("numeric64@1")
      if (["list", "text", "counter"].includes(tag)) need.add(tag + "@1")
      if (tag === "list") lists.add(JSON.stringify(path))
      if (tag === "text" && typeof path.at(-1) === "number") need.add("list-text@1")
      if (action === "splice") need.add("text@1")
      if (action === "inc") need.add("counter@1")
      if (["mark", "unmark"].includes(action)) need.add("text@1").add("marks@1")
      if (["splitBlock", "joinBlock", "updateSpans"].includes(action)) need.add("text@1").add("spans@1")
      if (action === "mark") checkMark(mutation[5])
      if (action === "splitBlock") checkBlock(mutation[3])
      if (action === "updateSpans") v.forEach(checkSpan)
      if (path.some((x) => typeof x === "number")) need.add("list@1")
    }
  }
  if (s.fixture && s.category === "interop") throw Error("fixture requires a single writer")
  if (s.fixture) {
    need.add("binary@1")
    need.add("changes@1")
  }
  if (s.fixture && !docs.has(s.fixture)) throw Error("missing fixture document")
  if (!s.steps.some((x) => x.expect !== undefined || x.same)) throw Error("missing assertion")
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
