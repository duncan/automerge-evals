import { test } from "node:test"
import assert from "node:assert/strict"
import { changeBody, changeHash, changeWitness, chunk, compressedChange, uleb } from "../runner/format.js"
import scalar from "../fixtures/atomic-02-null-bool.json" with { type: "json" }
import joined from "../fixtures/atomic-11-multi-actor.json" with { type: "json" }

const key = "__post_import"
const write = [{ key, meta: 2 }]
const deps = scalar.observation.heads
const make = (options = {}, rows = write) => chunk(1, changeBody(rows, options))

test("Rust fixture witnesses preserve operation order and immediate (not transitive) dependencies", () => {
  assert.deepEqual(changeWitness(scalar.payload.changes[0]), {
    hash: deps[0], actor: "aa", deps: [], seq: "1", start: "1", time: "0", message: "", suffix: "",
    ops: [
      { id: "1@aa", key: "n", value: { null: null }, pred: [] },
      { id: "2@aa", key: "f", value: { bool: false }, pred: [] },
      { id: "3@aa", key: "t", value: { bool: true }, pred: [] },
    ],
  })
  const [hash] = joined.observation.heads
  assert.deepEqual(changeWitness(joined.payload.changes.at(-1)), {
    hash, actor: "cc", deps: joined.observation.graph[hash], seq: "1", start: "3", time: "0", message: "", suffix: "",
    ops: [{ id: "3@cc", key: "joined", value: { bool: true }, pred: [] }],
  })
  assert.throws(() => changeWitness(joined.payload.changes[0]), /unsupported/)
})

test("either post-import writer can return raw or compressed changes", () => {
  for (const actor of ["eeee", "eeef"]) {
    const body = changeBody(write, { actor, deps, start: 4 })
    for (const bytes of [chunk(1, body), compressedChange(body)]) {
      assert.deepEqual(changeWitness(bytes), {
        hash: changeHash(body), actor, deps, seq: "1", start: "4", time: "0", message: "", suffix: "",
        ops: [{ id: `4@${actor}`, key, value: { bool: true }, pred: [] }],
      })
    }
  }
})

test("wide encoded fields, actor bytes, UTF-8 and arbitrary suffix bytes are lossless", () => {
  const actor = "0000ff"
  const seq = "18446744073709551615"
  const start = "9007199254740993"
  const time = "-9223372036854775808"
  const message = "\ufeffnote💡"
  const trailing = Buffer.from([0, 255])
  const rows = [{ key: "\ufeffé" }, { key: "e\u0301" }]
  const body = changeBody(rows, { actor, seq, start, time, message, trailing })
  assert.deepEqual(changeWitness(chunk(1, body)), {
    hash: changeHash(body), actor, seq, start, time, message, suffix: "00ff", deps: [],
    ops: rows.map(({ key }, i) => ({ id: `${9007199254740993n + BigInt(i)}@0000ff`, key, value: { bool: true }, pred: [] })),
  })
  assert.throws(() => changeWitness(make({ start: seq }, rows)), /overflow/)
  for (const options of [{ seq: 1n << 64n }, { start: 1n << 64n }, { time: 1n << 63n }])
    assert.throws(() => changeWitness(make(options)), /leb-64-bit/)
})

test("a correct checksum is not sufficient for a canonical root assignment", () => {
  for (const fields of [
    { obj: [0, 1] }, { elem: [0, 1] }, { insert: true }, { action: 0 }, { action: 3 }, { links: [[0, 1]] },
    { meta: 3 }, { meta: 18, value: "00" }, { key: "" }, { key: null },
  ]) assert.throws(() => changeWitness(make({}, [{ key, ...fields }])), /unsupported|expected/)
  const changeColumn = (spec, data) => (list) => list.map((col) => col[0] === spec ? [spec, data] : col)
  for (const options of [
    { actor: "" }, { seq: 0 }, { start: 0 }, { others: ["bb"] }, { extra: [[145, Buffer.from([127, 1])]] },
    { deps: [...deps, ...deps] }, { deps: ["ff".repeat(32), ...deps] }, { seqBytes: Buffer.from([129, 0]) },
    { edit: changeColumn(86, Buffer.from([1, 2])) }, // positive run for a singleton instead of a literal
    { edit: changeColumn(21, Buffer.from([127, 1, 255])) }, // invalid UTF-8
    { edit: changeColumn(112, Buffer.from([127, 1])) }, // nonzero pred count without IDs
    { edit: changeColumn(86, Buffer.concat([Buffer.from([127]), uleb(2n ** 63n + 2n)])) },
  ]) assert.throws(() => changeWitness(make(options)))
  assert.throws(() => changeWitness(make({}, [])))
  assert.throws(() => changeWitness(make({}, write.concat(write))))
})

test("strict framing, checksum, and full consumption of the deflate stream", () => {
  const raw = make()
  const compressed = compressedChange(changeBody(write))
  for (const bytes of [raw, compressed]) {
    const corrupt = Buffer.from(bytes)
    corrupt[4] ^= 1
    assert.throws(() => changeWitness(corrupt), /checksum/)
    assert.throws(() => changeWitness(bytes.subarray(0, -1)))
    assert.throws(() => changeWitness(Buffer.concat([bytes, raw])), /exactly one/)
  }
  const extra = Buffer.concat([compressed, Buffer.of(0)])
  extra[9]++ // one-byte length includes the junk
  assert.throws(() => changeWitness(extra), /trailing compressed data/)
  for (const bad of [scalar.payload.document, "", "0", raw.toString("hex") + "zz", raw.toString("hex").toUpperCase()])
    assert.throws(() => changeWitness(bad))
})
