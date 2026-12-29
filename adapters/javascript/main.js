import { createRequire } from "node:module"
import { isDeepStrictEqual } from "node:util"

// An npm alias in package.json selects another release.
const name = process.argv[2] ?? "@automerge/automerge"
const A = await import(name)
const { version } = createRequire(import.meta.url)("./node_modules/" + name + "/package.json")
const docs = new Map()
// What each document knows about each peer that it has connected to.
const sessions = new Map()
const hex = (data) => Buffer.from(data).toString("hex")
const bytes = (data) => Uint8Array.from(Buffer.from(data, "hex"))
function integer(x) {
  const n = Number(x)
  if (!Number.isSafeInteger(n)) throw Error("unsafe integer")
  return n
}
function unpack(v) {
  const [[tag, x]] = Object.entries(v)
  switch (tag) {
    case "null":
    case "bool":
    case "text":
      return x
    case "str":
      return new A.ImmutableString(x)
    case "bytes":
      return bytes(x)
    case "time":
      return new Date(integer(x))
    case "counter":
      return new A.Counter(integer(x))
    case "int":
      return integer(x) // insertAt treats an A.Int wrapper as a map
    case "list":
      return []
    case "map":
      return {}
    default:
      throw Error("unsupported value " + tag)
  }
}
// The contents of a block, which can nest.
function content(v) {
  if (v.map) return block(v.map)
  if (v.list) return v.list.map(content)
  return unpack(v)
}
const block = (map) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, content(v)]))
// Mark values are always scalars, so their strings need no wrapper.
const markValue = (v) => v.str ?? unpack(v)
const markValues = (marks = {}) =>
  Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, markValue(v)]))
// Documents whose positions count UTF-16 code units, as this package does. Others count scalars.
const native = new Set()
let nativeUnits = false
function utf16(text, index) {
  if (nativeUnits) return index
  const scalars = Array.from(text)
  if (index > scalars.length) throw Error("index outside text")
  return scalars.slice(0, index).join("").length
}
// The reverse of utf16.
const outward = (text, index) => (nativeUnits ? index : Array.from(text.slice(0, index)).length)
function mutate(root, [op, path, a, b, ...rest]) {
  const parent = path.slice(0, -1).reduce((o, k) => o[k], root)
  const k = path.at(-1)
  switch (op) {
    case "put":
      parent[k] = unpack(a)
      break
    case "insert":
      parent.insertAt(k, unpack(a))
      break
    case "inc":
      parent[k].increment(integer(a))
      break
    case "del":
      if (Array.isArray(parent)) parent.deleteAt(k)
      else delete parent[k]
      break
    case "splice": {
      const start = utf16(parent[k], a)
      A.splice(root, path, start, utf16(parent[k], a + b) - start, rest[0])
      break
    }
    case "mark":
    case "unmark": {
      const range = { start: utf16(parent[k], a), end: utf16(parent[k], b), expand: rest.at(-1) }
      if (op === "mark") A.mark(root, path, range, rest[0], markValue(rest[1]))
      else A.unmark(root, path, range, rest[0])
      break
    }
    case "splitBlock":
      A.splitBlock(root, path, utf16(parent[k], a), block(b))
      break
    case "replaceBlock":
      A.updateBlock(root, path, utf16(parent[k], a), block(b))
      break
    case "joinBlock":
      A.joinBlock(root, path, utf16(parent[k], a))
      break
    case "updateSpans": {
      const spans = a.map((s) =>
        s.block
          ? { type: "block", value: block(s.block) }
          : { type: "text", value: s.text, marks: markValues(s.marks) },
      )
      A.updateSpans(root, path, spans, { defaultExpand: b.default, perMarkExpand: b.marks ?? {} })
      break
    }
    default:
      throw Error("unknown mutation")
  }
}

function packScalar(v) {
  if (v === null) return { null: null }
  if (typeof v === "boolean") return { bool: v }
  if (typeof v === "number") return { int: String(integer(v)) }
  if (A.isImmutableString(v)) return { str: v.toString() }
  if (A.isCounter(v)) return { counter: String(integer(v.value)) }
  if (v instanceof Uint8Array) return { bytes: hex(v) }
  if (v instanceof Date) return { time: String(v.getTime()) }
}
const packMark = (v) => (typeof v === "string" ? { str: v } : packScalar(v))

function inspect(doc) {
  const objects = {},
    conflicts = {},
    marks = {},
    spans = {},
    graph = {},
    actors = {},
    metadata = {}
  const textIds = new Set()
  const conflictPaths = []
  function richText(text, ptr, keys) {
    const found = A.marks(doc, keys).map(({ name, start, end, value }) => ({
      name,
      start: outward(text, start),
      end: outward(text, end),
      value: packMark(value),
    }))
    if (found.length) marks[ptr] = found
    const parts = A.spans(doc, keys).map(({ type, value, marks }) => {
      if (type === "block") return { block: pack(value, "", false).map }
      const names = Object.entries(marks ?? {}).map(([k, v]) => [k, packMark(v)])
      return { text: value, ...(names.length && { marks: Object.fromEntries(names) }) }
    })
    if (parts.length) spans[ptr] = parts
  }
  function pack(v, path, visible, parent, key, keys = []) {
    const scalar = !Array.isArray(v) && packScalar(v)
    if (scalar) return scalar
    if (typeof v === "string") {
      if (visible && key === 0) throw Error("cannot observe text identity at list index zero")
      if (visible) {
        objects[path] = A.getObjectId(parent, key)
        richText(v, path, keys)
      }
      return { text: v }
    }
    if (visible && path) objects[path] = A.getObjectId(v)
    function child(k) {
      const ptr = path + "/" + String(k).replaceAll("~", "~0").replaceAll("/", "~1")
      const childKeys = visible ? [...keys, k] : keys
      if (visible && A.getConflicts(v, k)) conflictPaths.push({ ptr, keys: childKeys })
      return pack(v[k], ptr, visible, v, k, childKeys)
    }
    if (Array.isArray(v)) return { list: v.map((_, i) => child(i)) }
    return { map: Object.fromEntries(Object.keys(v).map((k) => [k, child(k)])) }
  }
  for (const change of A.getAllChanges(doc)) {
    // getConflicts erases the distinction between top-level scalar strings and text.
    const { hash, deps, actor, startOp, ops, message, time } = A.decodeChange(change)
    ops.forEach((op, i) => {
      if (["uint", "float64"].includes(op.datatype)) throw Error("requires numeric64@1")
      if (op.action === "makeText") textIds.add(startOp + i + "@" + actor)
    })
    graph[hash] = deps.sort()
    actors[hash] = actor
    // Only the first change of an actor holds its author, so ask the document.
    const author = A.getAuthorForActor(doc, actor)
    metadata[hash] = { time: String(time), ...(message !== null && { message }), ...(author !== null && { author }) }
  }
  // Read visible state directly from doc (never via clone) so live-document bugs remain observable.
  const state = pack(doc, "", true).map
  // Inspect conflicted subtrees inside a read-only change callback on a clone so getConflicts
  // returns live proxies preserving ImmutableString vs collaborative Text at any nesting depth.
  if (conflictPaths.length) {
    A.change(A.clone(doc), (root) => {
      for (const { ptr, keys } of conflictPaths) {
        const parent = keys.slice(0, -1).reduce((o, k) => o[k], root)
        const all = A.getConflicts(parent, keys.at(-1))
        if (all) {
          conflicts[ptr] = Object.fromEntries(
            Object.entries(all).map(([id, x]) => [
              id,
              typeof x === "string" && !textIds.has(id) ? { str: x } : pack(x, ptr, false),
            ]),
          )
        }
      }
    })
  }
  return {
    state,
    objects,
    conflicts,
    marks,
    spans,
    heads: A.getHeads(doc).sort(),
    graph,
    actors,
    metadata,
  }
}

// Follow a path to a list or text, whose positions count UTF-16 code units.
function sequence(d, { at, path }) {
  const doc = at ? A.view(d, at) : d
  return { doc, value: path.reduce((o, k) => o[k], doc) }
}
function cursor(d, r) {
  const { doc, value } = sequence(d, r)
  const index = typeof value === "string" && typeof r.index === "number" ? utf16(value, r.index) : r.index
  return A.getCursor(doc, r.path, index, r.move)
}
function position(d, r) {
  const { doc, value } = sequence(d, r)
  const index = A.getCursorPosition(doc, r.path, r.cursor)
  return typeof value === "string" ? outward(value, index) : index
}

// Positions count UTF-16 code units. Converting them would need the text as it is before each patch.
function packPatches(patches) {
  const packed = patches.flatMap(({ action, path, value, values, marks, length }) => {
    const tagged = (v) => {
      if (typeof v === "string") return { text: v }
      if (Array.isArray(v) && !v.length) return { list: [] }
      if (v instanceof Object && Object.getPrototypeOf(v) === Object.prototype && !Object.keys(v).length) return { map: {} }
      return packScalar(v)
    }
    const named = ({ name, start, end, value }) => ({ name, start, end, value: packMark(value) })
    switch (action) {
      case "put":
        return [["put", path, tagged(value)]]
      case "insert":
        return [["insert", path, values.map(tagged)]]
      case "del":
        return [["del", path, ...(typeof path.at(-1) === "number" ? [length ?? 1] : [])]]
      case "inc":
        // Two safe totals can be further apart than a safe integer.
        return [["inc", path, String(BigInt(value))]]
      case "splice": {
        const active = Object.fromEntries(Object.entries(marks ?? {}).map(([k, v]) => [k, packMark(v)]))
        return [["splice", path.slice(0, -1), path.at(-1), value, active]]
      }
      case "mark":
        return [["mark", path, marks.map(named)]]
      case "conflict":
        return []
      default:
        throw Error("unknown patch " + action)
    }
  })
  return { unit: "utf16", patches: packed }
}

function request(r) {
  const { op, doc: name, actor } = r
  let d = docs.get(name)
  const session = name + " " + r.peer
  const author = r.author && { author: r.author }
  if (r.unit || native.has(r.from)) native.add(name)
  nativeUnits = native.has(name)
  // Automerge passes on the patches of a change from elsewhere, or does nothing if it changed nothing.
  let reported = []
  const options = r.patches ? { patchCallback: (patches) => (reported = patches) } : {}
  switch (op) {
    case "hello":
      return {
        protocol: 2,
        version,
        capabilities: [
          "core@1",
          "list@1",
          "text@1",
          "counter@1",
          "binary@1",
          "changes@1",
          "history@1",
          "conflicts@1",
          "conflict-values@1",
          "queue@1",
          "marks@1",
          "spans@1",
          "cursors@1",
          "cursor-before@1",
          "cursor-exchange@1",
          "sync@1",
          "patches@1",
          "incremental@1",
          "edit-at@1",
          "edit-patches@1",
          "metadata@1",
          // Setting an author in 3.5.0 replaces the actor that was given with a random one.
          ...(version === "3.5.0" ? [] : ["authors@1"]),
          "read-only-sync@1",
          "start-cursors@1",
          "replace-block@1",
          "missing-changes@1",
          "utf16@1",
        ],
      }
    case "reset":
      docs.clear()
      sessions.clear()
      native.clear()
      return null
    case "create":
      d = A.init({ actor, ...author })
      break
    case "fork":
      d = A.clone(docs.get(r.from), { actor, ...author })
      break
    case "load":
      d = A.load(bytes(r.data), { actor, ...author, ...(r.allowMissing && { allowMissingChanges: true }) })
      break
    case "save":
      return hex(A.save(d))
    case "saveIncremental":
      return hex(r.since ? A.saveSince(d, r.since) : A.saveIncremental(d)) || null
    case "loadIncremental":
      d = A.loadIncremental(d, bytes(r.data), options)
      break
    case "diff":
      return packPatches(A.diff(d, r.before, r.after))
    case "edit":
      const edit = (root) => {
        for (const m of r.do) mutate(root, m)
      }
      const about = { time: integer(r.time ?? 0), ...(r.message !== undefined && { message: r.message }) }
      d = r.at ? A.changeAt(d, r.at, about, edit).newDoc : A.change(d, { ...about, ...options }, edit)
      break
    case "merge":
      // merge takes no options of its own, but uses those of the document.
      if (r.patches) d = A.clone(d, { actor: A.getActorId(d), ...options })
      d = A.merge(d, docs.get(r.from))
      break
    case "changes":
      return A.getChangesSince(d, r.since).map(hex)
    case "apply":
      ;[d] = A.applyChanges(d, r.data.map(bytes), options)
      break
    case "cursor":
      return cursor(d, r)
    case "position":
      return position(d, r)
    case "connect": {
      const fresh = A.initSyncState({ readOnly: r.readOnly })
      // A saved state doesn't say whether it was read-only.
      sessions.set(session, r.state ? { ...A.decodeSyncState(bytes(r.state)), readOnly: fresh.readOnly } : fresh)
      return null
    }
    case "saveSync":
      return hex(A.encodeSyncState(sessions.get(session)))
    case "send": {
      const [state, message] = A.generateSyncMessage(d, sessions.get(session))
      sessions.set(session, state)
      return message && hex(message)
    }
    case "receive": {
      const [next, state] = A.receiveSyncMessage(d, sessions.get(session), bytes(r.data), options)
      sessions.set(session, state)
      d = next
      break
    }
    case "inspect":
      return r.at ? inspectAt(d, r.at) : inspect(d)
    default:
      throw Error("unknown operation")
  }
  docs.set(name, d)
  return r.patches ? packPatches(reported) : null
}
// A past version can be copied, or read directly from the document as it is now.
function inspectAt(doc, at) {
  const view = A.view(doc, at)
  const copy = inspect(A.clone(view))
  const direct = inspect(view)
  for (const part of ["state", "objects", "marks", "spans"])
    if (!isDeepStrictEqual(direct[part], copy[part])) {
      const [was, copied] = [direct[part], copy[part]].map((x) => JSON.stringify(x))
      throw Error("read " + part + " at heads as " + was + ", but a clone has " + copied)
    }
  return copy
}
// Node's readline also ends lines at U+2028 and U+2029, which JSON allows in a string.
async function* lines(input) {
  let rest = ""
  for await (const data of input.setEncoding("utf8")) {
    const found = (rest + data).split("\n")
    rest = found.pop()
    yield* found
  }
}
for await (const line of lines(process.stdin)) {
  try {
    console.log(JSON.stringify({ ok: request(JSON.parse(line)) }))
  } catch (err) {
    console.log(JSON.stringify({ error: String(err) }))
  }
}
