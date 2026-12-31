import { test } from "node:test"
import assert from "node:assert/strict"
import { changeBody, changeHash, chunk, compressedChange, documentBody, sleb, uleb } from "../runner/format.js"
import { reconstructBatch, reconstructDocument } from "../runner/read-reconstruction.js"
import empty from "../fixtures/atomic-01-empty.json" with { type: "json" }
import scalar from "../fixtures/atomic-02-null-bool.json" with { type: "json" }

const hex = bytes => bytes.toString("hex")
const change = (rows, options) => hex(chunk(1, changeBody(rows, options)))
const document = (changes, ops, options) => hex(chunk(0, documentBody(changes, ops, options)))
const column = (spec, bytes) => list => list.map(col => col[0] === spec ? [spec, Buffer.from(bytes)] : col)
const rejects = (fn, message, kind = "invalid") => assert.throws(fn, { kind, message })
const unsupported = (fn, message) => rejects(fn, message, "unsupported")

test("each pinned route independently gives the fixture observation and full assignment trace", () => {
  const [hash] = scalar.observation.heads
  const trace = { [hash]: {
    actor: "aa", seq: "1", start: "1", maxOp: "3", time: "0", deps: [], message: "", suffix: "",
    ops: [
      { id: "1@aa", object: "_root", key: "n", value: { null: null }, pred: [] },
      { id: "2@aa", object: "_root", key: "f", value: { bool: false }, pred: [] },
      { id: "3@aa", object: "_root", key: "t", value: { bool: true }, pred: [] },
    ],
    bytes: scalar.payload.changes[0],
  } }
  for (const fixture of [empty, scalar]) {
    const expected = { observation: fixture.observation, trace: fixture === scalar ? trace : {} }
    assert.deepEqual(reconstructDocument(fixture.payload.document), expected)
    assert.deepEqual(reconstructBatch(fixture.payload.changes), expected)
  }
})

test("UTF-8 row order, scalar identity and ordinary own properties survive counter reordering", () => {
  const keys = ["\u{10000}", "\ue000", "é", "e\u0301", "\ufeffx", "__proto__", "constructor", "x".repeat(256)]
  const rows = keys.map((key, i) => ({ key, meta: i % 3 }))
  const ops = rows.map((row, i) => ({ ...row, id: [0, 128 + i] }))
  const options = { heads: [changeHash(changeBody(rows, { start: 128 }))] }
  const doc = () => document([{ seq: 1, maxOp: 135 }], ops, options)
  rejects(() => reconstructDocument(doc()), /key-order/)
  ops.sort((a, b) => Buffer.from(a.key).compare(Buffer.from(b.key)))
  const result = reconstructDocument(doc())
  assert.deepEqual(result, reconstructBatch([change(rows, { start: 128 })]))
  assert.equal(Object.keys(result.observation.state).length, keys.length)
  assert.deepEqual(result.observation.state.__proto__, { bool: true })
  assert.equal(Object.getPrototypeOf(result.observation.state), Object.prototype)
})

test("concurrent intervals, multiple heads, join and indirect actor resumption", () => {
  const a = [{ key: "a" }], b = [{ key: "b" }], c = [{ key: "c" }], d = [{ key: "d" }]
  const ha = changeHash(changeBody(a)), hb = changeHash(changeBody(b, { actor: "bb" }))
  const heads = [ha, hb].sort()
  const index = heads.map(h => h === ha ? 0 : 1)
  const batch = [change(a), change(b, { actor: "bb" })]
  const changes = [{ actor: 0, seq: 1, maxOp: 1 }, { actor: 1, seq: 1, maxOp: 1 }]
  const ops = [{ key: "a", id: [0, 1] }, { key: "b", id: [1, 1] }]
  const actors = ["aa", "bb", "cc"]
  const doc = options => document(changes, ops, { actors, heads, index, ...options })
  assert.deepEqual(reconstructDocument(doc()), reconstructBatch(batch.toReversed()))
  assert.deepEqual(reconstructDocument(doc({ index: [] })), reconstructBatch(batch))
  rejects(() => reconstructDocument(doc({ index: index.toReversed() })), /head index/)
  rejects(() => reconstructDocument(doc({ heads: [ha], index: [0] })), /head-hash/)
  rejects(() => reconstructDocument(doc({ index: [index[0]] })), /unexpected end/)
  const join = { actor: "cc", start: 7, deps: heads }
  const resume = { seq: 2, start: 8, deps: [changeHash(changeBody(c, join))] }
  batch.push(change(c, join), change(d, resume))
  changes.push({ actor: 2, seq: 1, maxOp: 7, deps: [1, 0] }, { actor: 0, seq: 2, maxOp: 8, deps: [2] })
  ops.push({ key: "c", id: [2, 7] }, { key: "d", id: [0, 8] })
  const final = { heads: [changeHash(changeBody(d, resume))], index: [3] }
  assert.deepEqual(reconstructDocument(doc(final)), reconstructBatch(batch))
  rejects(() => reconstructBatch(batch.toReversed()), /missing or out-of-order/)
  rejects(() => reconstructBatch([...batch.slice(0, 3), change(d, { ...resume, start: 7 })]), /ancestor maximum/)
  rejects(() => reconstructBatch([...batch.slice(0, 3), change(d, { ...resume, deps: [hb] })]), /not an ancestor/)
  changes[3].deps = [1]
  rejects(() => reconstructDocument(doc(final)), /not an ancestor/)
  changes[3].deps = [3]
  rejects(() => reconstructDocument(doc(final)), /cycle/)
})

test("document row ownership and full head hash, not just a checksum prefix", () => {
  const rows = [{ key: "a" }, { key: "b" }]
  const head = changeHash(changeBody(rows))
  const doc = (ids, options) => document([{ seq: 1, maxOp: 2 }], rows.map((r, i) => ({ ...r, id: ids[i] })), { heads: [head], ...options })
  const ids = [[0, 1], [0, 2]]
  assert.deepEqual(reconstructDocument(doc(ids)), reconstructBatch([change(rows)]))
  rejects(() => reconstructDocument(doc(ids, { heads: [head.slice(0, 8) + "00".repeat(28)] })), /head-hash/)
  rejects(() => reconstructDocument(doc([[0, 1], [0, 3]])), /unowned/)
  rejects(() => reconstructDocument(doc([[0, 1], [0, 1]])), /consecutive/)
  rejects(() => reconstructDocument(doc([[0, 1], [1, 2]])), /actor index/)
  rejects(() => reconstructDocument(doc(ids, { actors: ["bb", "aa"] })), /actor-order/)
  rejects(() => reconstructDocument(doc(ids, { edit: cols => cols.reverse() })), /column-order/)
  rejects(() => reconstructDocument(doc(ids, { edit: cols => [cols.find(([spec]) => spec === 21), ...cols] })), /column-unique/)
})

test("bounded expansion and precise kinds for malformed and out-of-profile encodings", () => {
  const rows = [{ key: "a" }, { key: "b" }]
  const batch = options => reconstructBatch([change(rows, options)])
  for (const [options, reason] of [
    [{ time: -1 }, /time/], [{ trailing: "x" }, /suffix/], [{ message: "m" }, /message/],
    [{ start: 65535 }, /counter/], [{ actor: "00".repeat(33) }, /actor length/],
    [{ edit: column(86, [126, 2, 2]) }, /noncanonical/],
    [{ edit: column(21, sleb(-(1n << 62n))) }, /assignments/],
    [{ edit: column(52, uleb(1n << 63n)) }, /assignments/],
  ]) unsupported(() => batch(options), reason)
  rejects(() => batch({ edit: column(21, [127, 1, 255]) }), /utf-8/i)
  rejects(() => batch({ seqBytes: Buffer.from([129, 0]) }), /leb-shortest/)
  rejects(() => batch({ seq: 2 }), /sequence-complete/)
  unsupported(() => reconstructBatch([hex(compressedChange(changeBody(rows)))]), /compressed/)
  unsupported(() => reconstructBatch([change([{ key: "é".repeat(129) }])]), /key length/)
  unsupported(() => reconstructBatch(Array(65).fill("")), /change count/)
  unsupported(() => reconstructBatch(Array(2).fill("00".repeat(524289))), /batch size/)
  const many = Array.from({ length: 512 }, (_, i) => ({ key: String(i) }))
  const first = change(many)
  assert.equal(Object.keys(reconstructBatch([first]).observation.state).length, 512)
  unsupported(() => reconstructBatch([first, change(rows, { actor: "bb" })]), /assignments/)
  const bomb = document([{ seq: 1, maxOp: 2 }], rows.map((r, i) => ({ ...r, id: [0, i + 1] })), {
    heads: [], editChanges: column(1, sleb(1n << 62n)),
  })
  unsupported(() => reconstructDocument(bomb), /changes/)
})

test("exact framing and checksum on both routes", () => {
  for (const [read, bytes] of [[reconstructDocument, scalar.payload.document], [s => reconstructBatch([s]), scalar.payload.changes[0]]]) {
    rejects(() => read(bytes + bytes), /one chunk/)
    rejects(() => read(bytes.slice(0, -2)), /unexpected end/)
    rejects(() => read(bytes.toUpperCase()), /lowercase/)
    rejects(() => read(bytes.slice(0, 8) + "00000000" + bytes.slice(16)), /checksum/)
  }
})

test("empty history is supported but a change with no assignments is not", () => {
  const emptyBody = changeBody([], { edit: () => [] })
  const first = changeBody([{ key: "x" }])
  const second = changeBody([], { actor: "bb", start: 2, deps: [changeHash(first)], edit: () => [] })
  const solo = document([{ seq: 1, maxOp: 0 }], [], { heads: [changeHash(emptyBody)], edit: () => [] })
  const two = document([{ seq: 1, maxOp: 1 }, { actor: 1, seq: 1, maxOp: 1, deps: [0] }],
    [{ key: "x", id: [0, 1] }], { actors: ["aa", "bb"], heads: [changeHash(second)] })
  for (const [doc, bodies] of [[solo, [emptyBody]], [two, [first, second]]]) {
    unsupported(() => reconstructDocument(doc), /empty change/)
    unsupported(() => reconstructBatch(bodies.map(body => hex(chunk(1, body)))), /empty change/)
  }
})

test("noncanonical dependencies differ from missing parents and unsorted heads", () => {
  const a = changeBody([{ key: "a" }]), b = changeBody([{ key: "b" }], { actor: "bb" })
  const batch = [a, b].map(body => hex(chunk(1, body)))
  const heads = [changeHash(a), changeHash(b)].sort()
  const join = deps => change([{ key: "c" }], { actor: "cc", start: 2, deps })
  for (const deps of [heads.toReversed(), [heads[0], heads[0]]]) {
    unsupported(() => reconstructBatch([...batch, join(deps)]), /noncanonical change dependencies/)
    rejects(() => reconstructBatch([join(deps)]), /missing or out-of-order/)
  }
  rejects(() => reconstructDocument(document([], [], { heads: heads.toReversed(), index: [] })), /sorted unique heads/)
})

test("wrong carriers and compressed columns inside a change are invalid", () => {
  const rows = [{ key: "x" }]
  rejects(() => reconstructDocument(hex(compressedChange(changeBody(rows)))), /expected chunk type/)
  const edit = cols => cols.map(([id, data]) => [id === 21 ? id | 8 : id, data])
  rejects(() => reconstructBatch([change(rows, { edit })]), /compressed change column/)
})

test("internal faults cannot confirm a negative input control", () => {
  const original = globalThis.TextDecoder
  try {
    globalThis.TextDecoder = undefined
    for (const read of [() => reconstructDocument(scalar.payload.document), () => reconstructBatch(scalar.payload.changes)])
      assert.throws(read, error => error instanceof TypeError && !Object.hasOwn(error, "kind"))
  } finally {
    globalThis.TextDecoder = original
  }
})
