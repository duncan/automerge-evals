// A small reader and writer for Automerge's binary format, written from the published draft and
// independent of Automerge. The writer makes files that follow or break one rule. The reader lists
// the rules that a file breaks. Only changeWitness interprets operations, for a narrow fixture profile.
// https://automerge.org/automerge-binary-format-spec/
import { createHash } from "node:crypto"
import { deflateRawSync, inflateRawSync } from "node:zlib"

const MAGIC = Buffer.from("856f4a83", "hex")
const sha = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest()
const cat = (...parts) => Buffer.concat(parts.map((p) => Buffer.from(p)))
export const DEFLATE = 8

export function uleb(value) {
  const out = []
  let n = BigInt(value)
  do {
    out.push(Number(n & 127n) | (n > 127n ? 128 : 0))
    n >>= 7n
  } while (n)
  return Buffer.from(out)
}
export function sleb(value) {
  const out = []
  let n = BigInt(value)
  for (;;) {
    const byte = Number(n & 127n)
    n >>= 7n
    if ((n === 0n && byte < 64) || (n === -1n && byte > 63)) return Buffer.from([...out, byte])
    out.push(byte | 128)
  }
}
const sized = (bytes) => cat(uleb(bytes.length), bytes)
const string = (s) => sized(Buffer.from(s))

// Runs of two or more equal values are runs, other values form literal runs, nulls are counted.
export function rle(values, encode) {
  const out = []
  let literal = []
  const flush = () => {
    if (literal.length) out.push(sleb(-literal.length), ...literal)
    literal = []
  }
  for (let i = 0; i < values.length; ) {
    let n = 1
    while (i + n < values.length && values[i + n] === values[i]) n++
    if (values[i] === null) {
      flush()
      out.push(sleb(0), uleb(n))
    } else if (n > 1) {
      flush()
      out.push(sleb(n), encode(values[i]))
    } else literal.push(encode(values[i]))
    i += n
  }
  flush()
  return Buffer.concat(out)
}
const delta = (values) => {
  let last = 0
  return rle(
    values.map((v) => {
      if (v === null) return null
      const d = v - last
      last = v
      return d
    }),
    sleb,
  )
}
const booleans = (values) => {
  const out = []
  let current = false
  let n = 0
  for (const v of values) {
    if (v === current) n++
    else {
      out.push(uleb(n))
      current = v
      n = 1
    }
  }
  return Buffer.concat([...out, uleb(n)])
}

export function chunk(type, body, { checksum, length } = {}) {
  const rest = cat([type], length ?? uleb(body.length), body)
  return cat(MAGIC, checksum ?? sha(rest).subarray(0, 4), rest)
}
export const changeHash = (body) => sha(cat([1], uleb(body.length), body)).toString("hex")
export function compressedChange(body) {
  const checksum = Buffer.from(changeHash(body).slice(0, 8), "hex")
  return chunk(2, deflateRawSync(body), { checksum })
}

// Drop columns whose values are all null, and write the rest in order.
const encodeColumns = (list) => {
  const used = list.filter(([, data]) => data)
  return {
    meta: cat(uleb(used.length), ...used.map(([spec, data]) => cat(uleb(spec), uleb(data.length)))),
    data: cat(...used.map(([, data]) => data)),
  }
}
const some = (values, encode) => (values.some((v) => v !== null) ? encode(values) : null)
const op = (o) => ({ obj: null, elem: null, key: null, insert: false, action: 1, meta: 2, value: "", expand: false, name: null, ...o })
// Rows of operations as columns. `links` holds predecessors in a change and successors in a document.
function operationColumns(rows, group, { ids, extra = [], edit = (c) => c }) {
  const ops = rows.map(op)
  const links = ops.flatMap((o) => o.links ?? [])
  const raw = Buffer.from(ops.map((o) => o.value).join(""), "hex")
  const columns = [
    [1, some(ops.map((o) => o.obj && o.obj[0]), (v) => rle(v, uleb))],
    [2, some(ops.map((o) => o.obj && o.obj[1]), (v) => rle(v, uleb))],
    [17, some(ops.map((o) => o.elem && o.elem[0]), (v) => rle(v, uleb))],
    [19, some(ops.map((o) => o.elem && o.elem[1]), delta)],
    [21, some(ops.map((o) => o.key), (v) => rle(v, string))],
    ...(ids ? [[33, rle(ops.map((o) => o.id[0]), uleb)], [35, delta(ops.map((o) => o.id[1]))]] : []),
    [52, booleans(ops.map((o) => o.insert))],
    [66, rle(ops.map((o) => o.action), uleb)],
    [86, rle(ops.map((o) => o.meta), uleb)],
    [87, raw.length ? raw : null],
    [group, rle(ops.map((o) => (o.links ?? []).length), uleb)],
    [group + 1, links.length ? rle(links.map((l) => l[0]), uleb) : null],
    [group + 3, links.length ? delta(links.map((l) => l[1])) : null],
    // Only marks use these two, so other rows leave them out.
    [148, ops.some((o) => o.expand) ? booleans(ops.map((o) => o.expand)) : null],
    [165, some(ops.map((o) => o.name), (v) => rle(v, string))],
    ...extra,
  ].sort(([a], [b]) => a - b)
  return encodeColumns(edit(columns))
}
export function changeBody(ops, o = {}) {
  const columns = operationColumns(ops, 112, o)
  return cat(
    uleb((o.deps ?? []).length),
    ...(o.deps ?? []).map((h) => Buffer.from(h, "hex")),
    sized(Buffer.from(o.actor ?? "aa", "hex")),
    o.seqBytes ?? uleb(o.seq ?? 1),
    uleb(o.start ?? 1),
    o.timeBytes ?? sleb(o.time ?? 0),
    string(o.message ?? ""),
    uleb((o.others ?? []).length),
    ...(o.others ?? []).map((a) => sized(Buffer.from(a, "hex"))),
    columns.meta,
    columns.data,
    o.trailing ?? "",
  )
}
export function documentBody(changes, ops, o = {}) {
  const deps = changes.flatMap((c) => c.deps ?? [])
  const changeColumns = encodeColumns(
    (o.editChanges ?? ((c) => c))(
      [
        [1, rle(changes.map((c) => c.actor ?? 0), uleb)],
        [3, delta(changes.map((c) => c.seq))],
        [19, delta(changes.map((c) => c.maxOp))],
        [35, delta(changes.map(() => 0))],
        [64, rle(changes.map((c) => (c.deps ?? []).length), uleb)],
        [67, deps.length ? delta(deps) : null],
        [86, rle(changes.map(() => 7), uleb)],
        ...(o.extraChanges ?? []),
      ].sort(([a], [b]) => a - b),
    ),
  )
  const operations = operationColumns(ops, 128, { ...o, ids: true })
  return cat(
    uleb((o.actors ?? ["aa"]).length),
    ...(o.actors ?? ["aa"]).map((a) => sized(Buffer.from(a, "hex"))),
    uleb(o.heads.length),
    ...o.heads.map((h) => Buffer.from(h, "hex")),
    changeColumns.meta,
    operations.meta,
    changeColumns.data,
    operations.data,
    ...(o.index ?? o.heads.map((_, i) => changes.length - o.heads.length + i)).map(uleb),
  )
}

export class Cursor {
  constructor(bytes, report, failure = Error) {
    Object.assign(this, { bytes, report, failure, at: 0 })
  }
  get done() {
    return this.at >= this.bytes.length
  }
  take(n) {
    if (n > this.bytes.length - this.at) throw this.failure("unexpected end of data")
    this.at += Number(n)
    return this.bytes.subarray(this.at - Number(n), this.at)
  }
  leb(signed) {
    let value = 0n
    let shift = 0n
    let byte
    let previous = 0
    do {
      if (shift > 70n) throw this.failure("integer does not end")
      previous = byte ?? 0
      byte = this.take(1)[0]
      value |= BigInt(byte & 127) << shift
      shift += 7n
    } while (byte & 128)
    if (signed && byte & 64) value -= 1n << shift
    const redundant = signed
      ? (byte === 0 && !(previous & 64)) || (byte === 127 && previous & 64)
      : byte === 0
    if (shift > 7n && redundant) this.report("leb-shortest")
    if (signed ? BigInt.asIntN(64, value) !== value : BigInt.asUintN(64, value) !== value)
      this.report("leb-64-bit")
    return value
  }
  uleb() {
    return Number(this.leb(false))
  }
  sized() {
    return this.take(this.leb(false))
  }
}

const repeat = (n, value) => {
  if (n > 1e6) throw Error("run is too long")
  return Array(n).fill(value)
}
function decodeRle(bytes, report, read, limit = Infinity) {
  const c = new Cursor(bytes, report)
  const out = []
  while (!c.done) {
    const n = c.leb(true)
    const count = n === 0n ? c.leb(false) : n < 0n ? -n : n
    if (count > limit - out.length) throw Error("too many assignments")
    if (n < 0n) for (let i = 0; i < count; i++) out.push(read(c))
    else out.push(...repeat(Number(count), n === 0n ? null : read(c)))
  }
  return out
}
function decodeColumn(type, bytes, report) {
  if (type === 3) {
    let last = 0
    return decodeRle(bytes, report, (c) => Number(c.leb(true))).map((d) => (d === null ? null : (last += d)))
  }
  if (type === 4) {
    const c = new Cursor(bytes, report)
    const out = []
    for (let v = false; !c.done; v = !v) out.push(...repeat(c.uleb(), v))
    return out
  }
  if (type === 5) return decodeRle(bytes, report, (c) => c.sized().toString("hex"))
  return decodeRle(bytes, report, (c) => c.uleb())
}

function readColumnMetadata(c) {
  return Array.from({ length: c.uleb() }, () => ({ spec: c.uleb(), length: c.uleb() }))
}
// Decode columns and check the rules they share. Returns a function that reads a column by its number.
function readColumns(c, metadata, report, { compressible }) {
  const columns = new Map()
  const seen = new Set()
  let last = -1
  for (const { spec, length } of metadata) {
    let data = c.take(length)
    const plain = spec & ~DEFLATE
    if (seen.has(plain)) report("column-unique")
    seen.add(plain)
    if (plain < last) report("column-order")
    last = Math.max(last, plain)
    if (spec & DEFLATE) {
      if (compressible) data = inflateRawSync(data)
      else {
        report("change-column-uncompressed")
        continue
      }
    }
    if (columns.has(plain)) continue
    const type = plain & 7
    const values = type === 7 ? data : decodeColumn(type, data, report)
    if (type === 7 ? !values.length : type !== 4 && values.every((v) => v === null)) report("column-omit-empty")
    columns.set(plain, values)
  }
  let rows = null
  const size = (n) => {
    if (rows === null) rows = n
    else if (rows !== n) report("column-equal-length")
  }
  for (const [spec, values] of columns) {
    const id = spec & ~15
    const group = columns.get(id)
    if ((spec & 7) === 7) {
      const meta = columns.get(id | 6)
      if (!meta) report("value-needs-metadata")
      else if (meta.reduce((n, m) => n + Math.floor((m ?? 0) / 16), 0) !== values.length) report("value-length")
    } else if ((spec & 7) === 0) {
      size(values.length)
      const counted = values.reduce((n, g) => n + (g ?? 0), 0)
      if (counted && ![1, 2, 3, 4, 5].some((type) => columns.has(id | type))) report("group-length")
    } else if (group) {
      if (group.reduce((n, g) => n + (g ?? 0), 0) !== values.length) report("group-length")
    } else size(values.length)
  }
  return { rows: rows ?? 0, get: (spec) => columns.get(spec) ?? [], specs: [...columns.keys()] }
}
const nullKey = (ops, i) =>
  (ops.get(21)[i] ?? null) === null && ((ops.get(17)[i] ?? null) === null || (ops.get(19)[i] ?? null) === null)

function readChange(body, report) {
  const c = new Cursor(body, report)
  const deps = Array.from({ length: c.uleb() }, () => c.take(32).toString("hex"))
  const actor = c.sized().toString("hex")
  const seq = c.uleb()
  c.uleb()
  c.leb(true)
  c.sized()
  Array.from({ length: c.uleb() }, () => c.sized())
  const ops = readColumns(c, readColumnMetadata(c), report, { compressible: false })
  // The head of a list has a key counter of 0 and no actor.
  for (let i = 0; i < ops.rows; i++) if (nullKey(ops, i) && ops.get(19)[i] !== 0) report("operation-key")
  return { kind: "change", hash: changeHash(body), deps, actor, seq, columns: ops, trailing: body.length - c.at }
}
function readDocument(body, report) {
  const c = new Cursor(body, report)
  const actors = Array.from({ length: c.uleb() }, () => c.sized().toString("hex"))
  if (actors.some((a, i) => i && a <= actors[i - 1])) report("actor-order")
  const heads = Array.from({ length: c.uleb() }, () => c.take(32).toString("hex"))
  if (heads.some((h, i) => i && h <= heads[i - 1])) report("head-order")
  const metadata = [readColumnMetadata(c), readColumnMetadata(c)]
  const changes = readColumns(c, metadata[0], report, { compressible: true })
  const ops = readColumns(c, metadata[1], report, { compressible: true })
  if (!c.done) for (const _ of heads) c.uleb()

  if (changes.get(67).some((d) => d === null || d < 0 || d >= changes.rows)) report("dependency-bounds")
  const byActor = new Map()
  for (let i = 0; i < changes.rows; i++) {
    const actor = changes.get(1)[i]
    if (!byActor.has(actor)) byActor.set(actor, [])
    byActor.get(actor).push({ seq: changes.get(3)[i], maxOp: changes.get(19)[i] })
  }
  for (const list of byActor.values()) {
    list.sort((a, b) => a.seq - b.seq)
    if (list.some((x, i) => x.seq !== i + 1)) report("sequence-complete")
    if (list.some((x, i) => i && x.maxOp <= list[i - 1].maxOp)) report("max-op-increases")
  }
  const hasChange = (actor, counter) => (byActor.get(actor) ?? []).some((x) => x.maxOp >= counter)
  const lamport = (a, b) => a[0] - b[0] || a[1] - b[1]
  let previous = null
  for (let i = 0; i < ops.rows; i++) {
    const [actor, counter] = [ops.get(33)[i], ops.get(35)[i]]
    if (ops.get(66)[i] === 3) report("document-no-deletes")
    if (nullKey(ops, i) && ops.get(19)[i] !== 0) report("operation-key")
    if (!hasChange(actor, counter)) report("operation-has-change")
    // Objects in the order of their IDs, then map keys by their UTF-8 bytes, then operation IDs.
    const row = { obj: [ops.get(2)[i] ?? 0, ops.get(1)[i] ?? 0], key: ops.get(21)[i] ?? null, id: [counter, actor] }
    if (previous) {
      const object = lamport(previous.obj, row.obj)
      if (object > 0) report("object-order")
      if (object === 0 && row.key !== null && previous.key !== null) {
        if (previous.key > row.key) report("key-order")
        if (previous.key === row.key && lamport(previous.id, row.id) >= 0) report("key-order")
      }
    }
    previous = row
  }
  const [succActors, succCounters] = [ops.get(129), ops.get(131)]
  for (let i = 0; i < Math.min(succActors.length, succCounters.length); i++)
    if (!hasChange(succActors[i], succCounters[i])) report("operation-has-change")
  return { kind: "document", heads, actors, changes, columns: ops }
}

// Read every chunk in a file and list the rules it breaks. Data too damaged to read breaks "readable".
export function inspectFile(file) {
  const broken = new Set()
  const report = (rule) => broken.add(rule)
  const chunks = []
  const c = new Cursor(file, report)
  try {
    while (!c.done) {
      if (!c.take(4).equals(MAGIC)) {
        report("chunk-magic")
        break
      }
      const checksum = c.take(4)
      const start = c.at
      const type = c.take(1)[0]
      let body = c.sized()
      let hashed = file.subarray(start, c.at)
      if (type === 2) {
        body = inflateRawSync(body)
        hashed = cat([1], uleb(body.length), body)
      }
      if (!sha(hashed).subarray(0, 4).equals(checksum)) report("chunk-checksum")
      if (type === 0) chunks.push(readDocument(body, report))
      else if (type === 1 || type === 2) chunks.push(readChange(body, report))
      else report("chunk-type")
    }
  } catch (e) {
    report("readable")
    broken.error = e.message
  }
  return { broken, chunks }
}

// A strict witness for one exported fixture write, separate from inspectFile's rule diagnostics.
// Compare the entire uncompressed body to the canonical encoding, not the compressor's output.
const witnessBytes = 1024 * 1024
function reject(rule) {
  throw Error(`change witness: ${rule}`)
}
function witnessBody(input) {
  if (typeof input === "string") {
    if (input.length > 2 * witnessBytes || input.length % 2 || /[^0-9a-f]/.test(input)) reject("invalid hex or size")
    input = Buffer.from(input, "hex")
  }
  if (!Buffer.isBuffer(input) || input.length > witnessBytes) reject("expected one small change")
  const c = new Cursor(input, reject)
  if (!c.take(4).equals(MAGIC)) reject("chunk-magic")
  const checksum = c.take(4)
  const type = c.take(1)[0]
  let body = c.sized()
  if (!c.done) reject("expected exactly one chunk")
  if (type === 2) {
    const { buffer, engine } = inflateRawSync(body, { info: true, maxOutputLength: witnessBytes })
    if (engine.bytesWritten !== body.length) reject("trailing compressed data")
    body = buffer
  } else if (type !== 1) reject("expected a change chunk")
  const hash = changeHash(body)
  if (checksum.toString("hex") !== hash.slice(0, 8)) reject("chunk-checksum")
  return { body, hash }
}

export function changeWitness(input) {
  const { body, hash } = witnessBody(input)
  const c = new Cursor(body, reject)
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  const deps = []
  for (let n = c.leb(false); n > 0n; n--) {
    const dep = c.take(32).toString("hex")
    if (deps.length && dep <= deps.at(-1)) reject("expected sorted unique dependencies")
    deps.push(dep)
  }
  const actor = c.sized().toString("hex")
  const seq = c.leb(false)
  const start = c.leb(false)
  const time = c.leb(true)
  const message = utf8.decode(c.sized())
  if (!actor || !seq || !start) reject("expected actor and positive seq/start")
  if (c.leb(false)) reject("unsupported extra actors")

  // Only key, insert, action, value metadata and predecessor count, in that order.
  const specs = [21, 52, 66, 86, 112]
  if (c.leb(false) !== BigInt(specs.length)) reject("unsupported columns")
  const lengths = specs.map((spec) => {
    if (c.leb(false) !== BigInt(spec)) reject("unsupported columns")
    return c.leb(false)
  })
  const [keys, insert, action, meta, pred] = lengths.map((n) => c.take(n))
  const trailing = body.subarray(c.at)
  const names = decodeRle(keys, reject, (r) => utf8.decode(r.sized()), 4096)
  if (!names.length || names.some((k) => !k) || new Set(names).size !== names.length) reject("expected distinct root keys")
  if (start + BigInt(names.length - 1) >= (1n << 64n)) reject("operation ID overflow")
  const tags = decodeRle(meta, reject, (r) => r.leb(false), names.length)
  if (tags.length !== names.length || tags.some((t) => ![0n, 1n, 2n].includes(t))) reject("expected null or boolean")
  const rows = names.map((key, i) => ({ key, meta: Number(tags[i]) }))
  if (!insert.equals(uleb(rows.length))) reject("unsupported or noncanonical insert column")
  if (!action.equals(rle(rows.map(() => 1), uleb))) reject("unsupported or noncanonical action column")
  if (!pred.equals(rle(rows.map(() => 0), uleb))) reject("unsupported or noncanonical pred column")
  const canonical = changeBody(rows, { deps, actor, seq, start, time, message, trailing })
  if (!canonical.equals(body)) reject("noncanonical change")
  const ops = rows.map(({ key, meta }, i) => ({
    id: `${start + BigInt(i)}@${actor}`,
    key,
    value: meta === 0 ? { null: null } : { bool: meta === 2 },
    pred: [],
  }))
  return {
    hash, actor, deps, seq: String(seq), start: String(start), time: String(time),
    message, suffix: trailing.toString("hex"), ops,
  }
}
