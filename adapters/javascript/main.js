import { createInterface } from "node:readline"
import { createRequire } from "node:module"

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
function utf16(text, index) {
  const scalars = Array.from(text)
  if (index > scalars.length) throw Error("index outside text")
  return scalars.slice(0, index).join("").length
}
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

function inspect(doc) {
  const objects = {},
    conflicts = {},
    marks = {},
    spans = {},
    graph = {},
    actors = {}
  const textIds = new Set()
  const conflictPaths = []
  const packMark = (v) => (typeof v === "string" ? { str: v } : pack(v, "", false))
  function richText(text, ptr, keys) {
    const scalars = (index) => Array.from(text.slice(0, index)).length
    const found = A.marks(doc, keys).map(({ name, start, end, value }) => ({
      name,
      start: scalars(start),
      end: scalars(end),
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
    if (v === null) return { null: null }
    if (typeof v === "boolean") return { bool: v }
    if (typeof v === "number") return { int: String(integer(v)) }
    if (!Array.isArray(v) && A.isImmutableString(v)) return { str: v.toString() }
    if (!Array.isArray(v) && A.isCounter(v)) return { counter: String(integer(v.value)) }
    if (v instanceof Uint8Array) return { bytes: hex(v) }
    if (v instanceof Date) return { time: String(v.getTime()) }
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
    const { hash, deps, actor, startOp, ops } = A.decodeChange(change)
    ops.forEach((op, i) => {
      if (["uint", "float64"].includes(op.datatype)) throw Error("requires numeric64@1")
      if (op.action === "makeText") textIds.add(startOp + i + "@" + actor)
    })
    graph[hash] = deps.sort()
    actors[hash] = actor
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
  }
}

// Follow a path to a list or text, whose positions count UTF-16 code units.
function sequence(d, { at, path }) {
  const doc = at ? A.view(d, at) : d
  return { doc, value: path.reduce((o, k) => o[k], doc) }
}
function cursor(d, r) {
  const { doc, value } = sequence(d, r)
  const index = typeof value === "string" && r.index !== "end" ? utf16(value, r.index) : r.index
  return A.getCursor(doc, r.path, index, r.move)
}
function position(d, r) {
  const { doc, value } = sequence(d, r)
  const index = A.getCursorPosition(doc, r.path, r.cursor)
  return typeof value === "string" ? Array.from(value.slice(0, index)).length : index
}

function request(r) {
  const { op, doc: name, actor } = r
  let d = docs.get(name)
  const session = name + " " + r.peer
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
        ],
      }
    case "reset":
      docs.clear()
      sessions.clear()
      return null
    case "create":
      d = A.init({ actor })
      break
    case "fork":
      d = A.clone(docs.get(r.from), { actor })
      break
    case "load":
      d = A.load(bytes(r.data), { actor })
      break
    case "save":
      return hex(A.save(d))
    case "edit":
      d = A.change(d, { time: 0 }, (root) => {
        for (const m of r.do) mutate(root, m)
      })
      break
    case "merge":
      d = A.merge(d, docs.get(r.from))
      break
    case "changes":
      return A.getChangesSince(d, r.since).map(hex)
    case "apply":
      ;[d] = A.applyChanges(d, r.data.map(bytes))
      break
    case "cursor":
      return cursor(d, r)
    case "position":
      return position(d, r)
    case "connect":
      sessions.set(session, r.state ? A.decodeSyncState(bytes(r.state)) : A.initSyncState())
      return null
    case "saveSync":
      return hex(A.encodeSyncState(sessions.get(session)))
    case "send": {
      const [state, message] = A.generateSyncMessage(d, sessions.get(session))
      sessions.set(session, state)
      return message && hex(message)
    }
    case "receive": {
      const [next, state] = A.receiveSyncMessage(d, sessions.get(session), bytes(r.data))
      sessions.set(session, state)
      d = next
      break
    }
    case "inspect":
      return inspect(r.at ? A.clone(A.view(d, r.at)) : d)
    default:
      throw Error("unknown operation")
  }
  docs.set(name, d)
  return null
}
for await (const line of createInterface({ input: process.stdin })) {
  try {
    console.log(JSON.stringify({ ok: request(JSON.parse(line)) }))
  } catch (err) {
    console.log(JSON.stringify({ error: String(err) }))
  }
}
