// Independent of adapters and companion payloads. See docs/read-checkpoint.md for the
// profile. In particular, document columns need not use the canonical change RLE.
import { createHash } from "node:crypto"
import { inflateRawSync } from "node:zlib"
import { Cursor, changeBody, changeWitness, chunk, DEFLATE } from "./format.js"

const MAX_BYTES = 1024 * 1024
const MAX_ACTORS = 16
const MAX_CHANGES = 64
const MAX_OPS = 512
const MAX_COUNTER = 65535

const invalidInput = message => Object.assign(Error(message), { kind: "invalid" })
export function invalid(message) {
  throw invalidInput(message)
}
export function unsupported(message) {
  throw Object.assign(Error(message), { kind: "unsupported" })
}
// Only known input errors receive a refusal kind. Internal failures (including
// a failed canonical witness self-check) must escape and block scoring.
export const cursor = bytes => new Cursor(bytes, invalid, invalidInput)
export function bounded(n, limit, field) {
  if (n > limit) unsupported(`${field} exceeds ${limit}`)
  return Number(n)
}
export function hexSize(hex) {
  if (typeof hex !== "string" || hex.length % 2) invalid("expected hex byte string")
  return hex.length / 2
}
function body(hex, expectedType) {
  if (/[^0-9a-f]/.test(hex)) invalid("expected lowercase hex")
  const bytes = Buffer.from(hex, "hex")
  const c = cursor(bytes)
  if (c.take(4).toString("hex") !== "856f4a83") invalid("chunk-magic")
  const checksum = c.take(4)
  const type = c.take(1)[0]
  const data = c.sized()
  if (!c.done) invalid("expected exactly one chunk")
  if (type === 2 && expectedType === 1) unsupported("compressed change")
  if (type !== expectedType) invalid(`expected chunk type ${expectedType}`)
  const hash = createHash("sha256").update(bytes.subarray(8)).digest()
  if (!checksum.equals(hash.subarray(0, 4))) invalid("chunk-checksum")
  return cursor(data)
}
function actor(c) {
  const bytes = c.sized()
  if (!bytes.length) invalid("empty actor")
  bounded(bytes.length, 32, "actor length")
  return bytes.toString("hex")
}
function hashes(c, name) {
  const list = []
  for (let n = bounded(c.leb(false), MAX_CHANGES, name); n; n--) {
    const hash = c.take(32).toString("hex")
    if (name === "heads" && list.length && hash <= list.at(-1)) invalid(`expected sorted unique ${name}`)
    list.push(hash)
  }
  return list
}

const historySpecs = [0x01, 0x03, 0x13, 0x23, 0x40, 0x43, 0x56]
const documentSpecs = [0x15, 0x21, 0x23, 0x34, 0x42, 0x56, 0x80]
const registerSpecs = [...documentSpecs, 0x81, 0x83]
const mapSpecs = [0x01, 0x02, ...registerSpecs]
const listSpecs = [0x01, 0x02, 0x11, 0x13, ...registerSpecs]
const counterSpecs = [...registerSpecs, 0x57]
const listCounterSpecs = [...listSpecs, 0x57]
const markSpecs = [...listCounterSpecs, 0x94, 0xa5]
const changeSpecs = [0x15, 0x34, 0x42, 0x56, 0x70]
// Keyed by layout, since 0x01 and 0x13 mean something else in history columns.
const listNullable = [0x01, 0x02, 0x11, 0x13, 0x15]
const nullableSpecs = new Map([
  [mapSpecs, [0x01, 0x02]], [listSpecs, listNullable], [listCounterSpecs, listNullable], [markSpecs, [...listNullable, 0xa5]],
])
// Columns left out if every row has the default: no raw bytes, no expansion and
// no mark name.
const optionalSpecs = [0x57, 0x94, 0xa5]
// Group members are optional for empty groups. Their lengths are checked
// against the sum of the counts, not the number of rows.
const memberFields = new Map([[0x43, "dependency count"], [0x81, "successor count"], [0x83, "successor count"]])
// Keyed by plain spec. When opted in, a document column may also have the DEFLATE
// bit, which is no part of its identity: order and uniqueness ignore it.
function metadata(c, allowed, payload) {
  const lengths = new Map(), compressed = new Set()
  let previous = -1
  // At most allowed.length distinct specs can pass, even with a huge count.
  for (let n = c.leb(false); n; n--) {
    const stored = bounded(c.leb(false), 0xff, "column spec")
    if (stored & DEFLATE && allowed === changeSpecs) invalid("compressed change column")
    if (stored & DEFLATE && !payload) unsupported("compressed column")
    const spec = stored & ~DEFLATE
    if (lengths.has(spec)) invalid("column-unique")
    if (spec < previous) invalid("column-order")
    if (!allowed.includes(spec)) unsupported(`column 0x${spec.toString(16)}`)
    previous = spec
    if (stored & DEFLATE) compressed.add(spec)
    lengths.set(spec, c.leb(false))
  }
  // Root-only rows omit every object and element column, never just some. Once
  // there are items, only the element actor may be absent: all follow the head.
  const references = (nullableSpecs.get(allowed) ?? []).filter(spec => spec !== 0x15 && spec !== 0xa5)
  const rootOnly = !references.some(spec => lengths.has(spec))
  if (lengths.size) for (const spec of allowed) {
    if (memberFields.has(spec) || optionalSpecs.includes(spec) || lengths.has(spec)) continue
    if (references.includes(spec) && (rootOnly || spec === 0x11)) continue
    if (allowed !== changeSpecs && (spec === 0x34 || (spec === 0x23 && allowed === historySpecs)))
      unsupported(`omitted column 0x${spec.toString(16)}`)
    invalid(`missing column 0x${spec.toString(16)}`)
  }
  return { lengths, compressed }
}

// One budget serves the data of every column in both directories, as stored if
// plain and as expanded if compressed, charged in file order.
// Node ignores bytes after the final DEFLATE block, so compare what it consumed.
// Of its errors, only those about the stream or the limit concern the input.
function payloads() {
  let remaining = MAX_BYTES
  const exceeded = () => unsupported(`column data exceeds ${MAX_BYTES}`)
  function charge(bytes) {
    if (bytes.length > remaining) exceeded()
    remaining -= bytes.length
    return bytes
  }
  return (bytes, spec, compressed) => {
    if (!compressed) return charge(bytes)
    const field = `compressed column 0x${spec.toString(16)}`
    let result
    try {
      // One more than remains, since Node takes no limit of zero.
      result = inflateRawSync(bytes, { info: true, maxOutputLength: remaining + 1 })
    } catch (error) {
      if (error.code === "ERR_BUFFER_TOO_LARGE") exceeded()
      if (["Z_DATA_ERROR", "Z_BUF_ERROR"].includes(error.code)) invalid(`malformed ${field}`)
      throw error
    }
    const { buffer, engine } = result
    charge(buffer)
    if (engine.bytesWritten !== bytes.length) invalid(`trailing data in ${field}`)
    if (!buffer.length) invalid(`empty ${field}`)
    return buffer
  }
}

// No unbounded array creation or rounding of LEBs through Number.
function column(c, spec, limit, field, nullable, inserts, strictFlags) {
  const values = []
  if ((spec & 7) === 4) {
    let insert = false
    while (!c.done) {
      const n = bounded(c.leb(false), limit - values.length, field)
      if (strictFlags && !n && (insert || values.length)) invalid("empty boolean run")
      if (insert && n && !inserts) unsupported("insert operation")
      for (let i = 0; i < n; i++) values.push(insert)
      insert = !insert
    }
    return values
  }
  const delta = (spec & 7) === 3
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  function read() {
    if ((spec & 7) !== 5) return c.leb(delta)
    const name = spec === 0x15 ? "key" : "mark name", bytes = c.sized()
    if (!bytes.length) unsupported(`empty ${name}`)
    bounded(bytes.length, 256, `${name} length`)
    try {
      return utf8.decode(bytes)
    } catch (error) {
      if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") invalid(`invalid UTF-8 ${name}`)
      throw error
    }
  }
  let last = 0n
  while (!c.done) {
    const run = c.leb(true)
    if (!run) {
      if (!nullable) invalid(`null run in column 0x${spec.toString(16)}`)
      const count = bounded(c.leb(false), limit - values.length, field)
      if (!count) invalid("empty null run")
      for (let i = 0; i < count; i++) values.push(null)
      continue
    }
    const count = bounded(run < 0 ? -run : run, limit - values.length, field)
    const repeated = run > 0 ? read() : undefined
    for (let i = 0; i < count; i++) {
      const v = repeated ?? read()
      values.push(delta ? (last += v) : v)
    }
  }
  return values
}
function columns(c, { lengths, compressed }, limit, field, allowed, payload) {
  const data = new Map()
  const inserts = [listSpecs, listCounterSpecs, markSpecs].includes(allowed)
  let size
  for (const [spec, length] of lengths) {
    const stored = c.take(length)
    const bytes = payload ? payload(stored, spec, compressed.has(spec)) : stored
    // Raw value bytes have no rows of their own. Only the caller, knowing each
    // row's tag and length, can divide them.
    if (spec === 0x57) {
      if (!bytes.length) invalid("empty value column")
      data.set(spec, bytes)
      continue
    }
    const group = memberFields.get(spec)
    const nullable = nullableSpecs.get(allowed)?.includes(spec) ?? false
    const values = column(cursor(bytes), spec, group ? MAX_CHANGES ** 2 : limit, group ?? field, nullable, inserts, allowed === markSpecs)
    if (nullable && values.every(v => v === null)) invalid(`all-null column 0x${spec.toString(16)}`)
    if (!group) {
      size ??= values.length
      if (size !== values.length) invalid(`column-equal-length: 0x${spec.toString(16)}`)
    }
    data.set(spec, values)
  }
  return (spec) => data.get(spec) ?? []
}
function assignments(get, links) {
  return get(0x15).map((key, i) => {
    if (get(0x42)[i] !== 1n) unsupported("expected set action")
    if (get(links)[i] !== 0n) unsupported("expected no predecessors or successors")
    return { key, meta: bounded(get(0x56)[i], 2, "null/boolean tag") }
  })
}

// Replay in dependency order. Actor continuity is a property of the causal past,
// not just a count of changes already encountered in this traversal.
function history() {
  const graph = {}, actors = {}, trace = {}
  const state = new Map(), closure = new Map(), previous = new Map(), tips = new Set()
  function append(rows, options, original) {
    const { actor, seq, start, deps } = options
    const maxOp = start + rows.length - 1
    if (!rows.length) unsupported("empty change")
    bounded(maxOp, MAX_COUNTER, "maximum counter")
    const past = new Set()
    for (const dep of deps) {
      if (!closure.has(dep)) invalid(`missing or out-of-order dependency ${dep}`)
      past.add(dep)
      for (const ancestor of closure.get(dep)) past.add(ancestor)
      tips.delete(dep)
    }
    if (deps.some((hash, i) => i && hash <= deps[i - 1])) unsupported("noncanonical change dependencies")
    const prior = previous.get(actor)
    if (seq !== (prior ? Number(trace[prior].seq) : 0) + 1) invalid(`sequence-complete: ${seq}@${actor}`)
    if (prior && !past.has(prior)) invalid(`previous change of actor ${actor} is not an ancestor`)
    for (const hash of past) {
      if (start <= Number(trace[hash].maxOp)) invalid(`start ${start} must exceed ancestor maximum ${trace[hash].maxOp}`)
    }
    for (const { key } of rows) {
      if (state.has(key)) unsupported(`repeated root key ${JSON.stringify(key)}`)
      state.set(key, null)
    }
    const bytes = chunk(1, changeBody(rows, options)).toString("hex")
    if (original !== undefined && bytes !== original) unsupported("noncanonical change encoding")
    // Only witness bounded, uncompressed, canonical chunks. On the batch route
    // equality above establishes that we are hashing the actual input bytes.
    const { hash, ops, ...fields } = changeWitness(bytes)
    for (const { key, value } of ops) state.set(key, value)
    trace[hash] = { ...fields, maxOp: String(maxOp), ops: ops.map(op => ({ ...op, object: "_root" })), bytes }
    actors[hash] = actor
    graph[hash] = deps
    tips.add(hash)
    closure.set(hash, past)
    previous.set(actor, hash)
    return hash
  }
  function result() {
    const observation = { state: Object.fromEntries(state), objects: {}, conflicts: {}, heads: [...tips].sort(), graph, actors }
    return { observation, trace }
  }
  return { append, result }
}

export function reconstructBatch(hexArray) {
  if (!Array.isArray(hexArray)) invalid("expected change array")
  bounded(hexArray.length, MAX_CHANGES, "change count")
  let size = 0
  for (const hex of hexArray) size = bounded(size + hexSize(hex), MAX_BYTES, "batch size")
  const h = history(), actors = new Set()
  let remaining = MAX_OPS
  for (const hex of hexArray) {
    const c = body(hex, 1)
    const deps = hashes(c, "dependencies")
    const id = actor(c)
    bounded(actors.add(id).size, MAX_ACTORS, "actor count")
    const seq = bounded(c.leb(false), MAX_CHANGES, "actor sequence")
    const start = bounded(c.leb(false), MAX_COUNTER, "start counter")
    if (!seq || !start) invalid("expected positive sequence and start")
    if (c.leb(true)) unsupported("nonzero time")
    if (c.sized().length) unsupported("nonempty message")
    if (c.leb(false)) unsupported("other actors in change")
    const rows = assignments(columns(c, metadata(c, changeSpecs), remaining, "assignments", changeSpecs), 0x70)
    if (!c.done) unsupported("nonempty suffix")
    remaining -= rows.length
    h.append(rows, { actor: id, seq, start, deps }, hex)
  }
  return h.result()
}

export function lookup(items, index, name) {
  if (index < 0 || index >= items.length) invalid(`${name} index ${index} out of bounds`)
  return items[Number(index)]
}
function changesFromColumns(get, actors) {
  const indices = get(0x43)
  let offset = 0
  const changes = get(0x01).map((index, i) => {
    const actor = lookup(actors, index, "change actor")
    const seq = bounded(get(0x03)[i], MAX_CHANGES, "actor sequence")
    const maxOp = bounded(get(0x13)[i], MAX_COUNTER, "maximum counter")
    if (seq < 1 || maxOp < 0) invalid("expected positive sequence and nonnegative maximum")
    if (get(0x23)[i]) unsupported("nonzero time")
    if (get(0x56)[i] !== 7n) unsupported("expected empty change suffix")
    const count = bounded(get(0x40)[i], MAX_CHANGES, "dependency count")
    const deps = indices.slice(offset, offset + count)
    offset += count
    if (deps.length !== count) invalid("missing dependency indices")
    if (new Set(deps).size !== count) invalid("duplicate dependency index")
    return { actor, seq, maxOp, deps, rows: [] }
  })
  if (offset !== indices.length) invalid("extra dependency indices")
  return changes
}

function distribute(changes, get, actors) {
  const byActor = new Map(actors.map(a => [a, []]))
  for (const change of changes) byActor.get(change.actor).push(change)
  for (const list of byActor.values()) {
    list.sort((a, b) => a.seq - b.seq)
    for (const [i, change] of list.entries()) {
      if (change.seq !== i + 1) invalid("sequence-complete")
      if (i && change.maxOp <= list[i - 1].maxOp) invalid("max-op-increases")
    }
  }
  let previous
  for (const [i, row] of assignments(get, 0x80).entries()) {
    const bytes = Buffer.from(row.key)
    if (previous && previous.compare(bytes) > 0) invalid("key-order")
    previous = bytes
    const actor = lookup(actors, get(0x21)[i], "operation actor")
    const counter = bounded(get(0x23)[i], MAX_COUNTER, "operation counter")
    if (counter < 1) invalid("expected positive operation counter")
    const owner = byActor.get(actor).find(change => counter <= change.maxOp)
    if (!owner) invalid(`operation-has-change: unowned ${counter}@${actor}`)
    owner.rows.push({ ...row, counter })
  }
  for (const change of changes) {
    const { rows, maxOp } = change
    if (!rows.length) unsupported("empty change")
    rows.sort((a, b) => a.counter - b.counter)
    change.start = maxOp - rows.length + 1
    if (rows.some((row, i) => row.counter !== change.start + i)) invalid("expected consecutive counters through maxOp")
  }
}

// Share the bounded framing, history and optional head-index checks. Each layout
// admits only its own columns: "register" adds successor IDs, "map" also object
// references, and "list" also element references, insertions and absent keys.
// "counter" adds only raw value bytes to "register", as "list-counter" does to "list".
// "text" has the columns of "list-counter", with UTF-8 in place of integers, and
// "mark" adds the expansion and name of each mark to them.
const layouts = {
  atomic: documentSpecs, register: registerSpecs, map: mapSpecs, list: listSpecs, counter: counterSpecs,
  "list-counter": listCounterSpecs, text: listCounterSpecs, mark: markSpecs,
}
// Compressed columns are opt-in. The checksum covers the document as stored, and
// each expanded column then has to meet every rule for a plain one.
export function documentColumns(hex, layout = "atomic", { compressed = false } = {}) {
  const opSpecs = layouts[layout], payload = compressed ? payloads() : undefined
  bounded(hexSize(hex), MAX_BYTES, "document size")
  const c = body(hex, 0)
  const actors = []
  for (let n = bounded(c.leb(false), MAX_ACTORS, "actor count"); n; n--) {
    const id = actor(c)
    if (actors.length && id <= actors.at(-1)) invalid("actor-order")
    actors.push(id)
  }
  const heads = hashes(c, "heads")
  const changeMetadata = metadata(c, historySpecs, payload)
  const opMetadata = metadata(c, opSpecs, payload)
  const changes = changesFromColumns(columns(c, changeMetadata, MAX_CHANGES, "changes", historySpecs, payload), actors)
  const get = columns(c, opMetadata, MAX_OPS, "assignments", opSpecs, payload)
  function checkHeads(tips) {
    if (heads.length !== tips.length || heads.some((head, i) => head !== tips[i])) invalid("head-hash: expected all reconstructed tips")
    if (!c.done) for (const head of heads) {
      if (lookup(changes, c.leb(false), "head").hash !== head) invalid("head index does not match hash")
    }
    if (!c.done) invalid("trailing document bytes")
  }
  // Plain specs, without the DEFLATE bit, in file order.
  const expanded = { history: [...changeMetadata.compressed], operations: [...opMetadata.compressed] }
  return { actors, changes, get, checkHeads, expanded }
}

export function reconstructDocument(hex) {
  const { actors, changes, get, checkHeads } = documentColumns(hex)
  distribute(changes, get, actors)

  // Resolve document indices to full hashes before sorting immediate parents.
  // Neither the supplied heads nor their optional indices participate in this.
  const h = history()
  function visit(change) {
    if (change.hash) return change.hash
    if (change.visiting) invalid("dependency cycle")
    change.visiting = true
    const deps = change.deps.map(index => visit(lookup(changes, index, "dependency"))).sort()
    const { actor, seq, start, rows } = change
    change.hash = h.append(rows, { actor, seq, start, deps })
    return change.hash
  }
  changes.forEach(visit)
  const result = h.result()
  checkHeads(result.observation.heads)
  return result
}
