import { createInterface } from "node:readline"
import { createRequire } from "node:module"

// An npm alias in package.json selects another release.
const name = process.argv[2] ?? "@automerge/automerge"
const A = await import(name)
const { version } = createRequire(import.meta.url)("./node_modules/" + name + "/package.json")
const docs = new Map()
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
function mutate(root, [op, path, a, b, text]) {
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
      const scalars = Array.from(parent[k])
      if (a + b > scalars.length) throw Error("splice outside text")
      A.splice(
        root,
        path,
        scalars.slice(0, a).join("").length,
        scalars.slice(a, a + b).join("").length,
        text,
      )
      break
    }
    default:
      throw Error("unknown mutation")
  }
}

function inspect(doc) {
  const objects = {},
    conflicts = {},
    graph = {}
  const textIds = new Set()
  const conflictPaths = []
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
      if (visible) objects[path] = A.getObjectId(parent, key)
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
    heads: A.getHeads(doc).sort(),
    graph,
  }
}

function request(r) {
  const { op, doc: name, actor } = r
  let d = docs.get(name)
  switch (op) {
    case "hello":
      return {
        protocol: 1,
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
        ],
      }
    case "reset":
      docs.clear()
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
