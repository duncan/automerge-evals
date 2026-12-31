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
  assert.throws(() => changeWitness(joined.payload.changes[0]), /unsupported columns/)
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
  assert.throws(() => changeWitness(make({ start: seq }, rows)), /operation ID overflow/)
  for (const options of [{ seq: 1n << 64n }, { start: 1n << 64n }, { time: 1n << 63n }])
    assert.throws(() => changeWitness(make(options)), /leb-64-bit/)
})

const changeColumn = (spec, bytes) => (list) => list.map((col) => col[0] === spec ? [spec, Buffer.from(bytes)] : col)

test("split runs of the same values fail canonical encoding, not operation semantics", () => {
  const rows = [{ key: "a" }, { key: "b" }]
  assert.equal(changeWitness(make({}, rows)).ops.length, 2)
  for (const [spec, bytes, reason] of [
    [66, [1, 1, 1, 1], /unsupported or noncanonical action column/],
    [112, [1, 0, 1, 0], /unsupported or noncanonical pred column/],
    [52, [1, 0, 1], /unsupported or noncanonical insert column/],
  ]) assert.throws(() => changeWitness(make({ edit: changeColumn(spec, bytes) }, rows)), reason)
})

test("a correct checksum is not sufficient for a canonical root assignment", () => {
  for (const [fields, reason] of [
    [{ obj: [0, 1] }, /unsupported columns/],
    [{ elem: [0, 1] }, /unsupported columns/],
    [{ insert: true }, /unsupported or noncanonical insert column/],
    [{ action: 0 }, /unsupported or noncanonical action column/],
    [{ action: 3 }, /unsupported or noncanonical action column/],
    [{ links: [[0, 1]] }, /unsupported columns/],
    [{ meta: 3 }, /expected null or boolean/],
    [{ meta: 18, value: "00" }, /unsupported columns/],
    [{ key: "" }, /expected distinct root keys/],
    [{ key: null }, /unsupported columns/],
  ]) assert.throws(() => changeWitness(make({}, [{ key, ...fields }])), reason)
  for (const options of [{ actor: "" }, { seq: 0 }, { start: 0 }])
    assert.throws(() => changeWitness(make(options)), /expected actor and positive seq\/start/)
  for (const [options, reason] of [
    [{ others: ["bb"] }, /unsupported extra actors/],
    [{ extra: [[145, Buffer.from([127, 1])]] }, /unsupported columns/],
    [{ deps: [...deps, ...deps] }, /expected sorted unique dependencies/],
    [{ deps: ["ff".repeat(32), ...deps] }, /expected sorted unique dependencies/],
    [{ seqBytes: Buffer.from([129, 0]) }, /leb-shortest/],
    [{ edit: changeColumn(86, [1, 2]) }, /noncanonical change/], // positive singleton run
    [{ edit: changeColumn(21, [127, 1, 255]) }, { code: "ERR_ENCODING_INVALID_ENCODED_DATA" }],
    [{ edit: changeColumn(112, [127, 1]) }, /unsupported or noncanonical pred column/],
    [{ edit: changeColumn(86, [127, ...uleb(2n ** 63n + 2n)]) }, /expected null or boolean/],
  ]) assert.throws(() => changeWitness(make(options)), reason)
  assert.throws(() => changeWitness(make({}, [])), /unsupported columns/)
  assert.throws(() => changeWitness(make({}, write.concat(write))), /expected distinct root keys/)
})

test("strict framing, checksum, and full consumption of the deflate stream", () => {
  const raw = make()
  const compressed = compressedChange(changeBody(write))
  for (const bytes of [raw, compressed]) {
    const corrupt = Buffer.from(bytes)
    corrupt[4] ^= 1
    assert.throws(() => changeWitness(corrupt), /chunk-checksum/)
    assert.throws(() => changeWitness(bytes.subarray(0, -1)), /unexpected end of data/)
    assert.throws(() => changeWitness(Buffer.concat([bytes, raw])), /expected exactly one chunk/)
  }
  const extra = Buffer.concat([compressed, Buffer.of(0)])
  extra[9]++ // one-byte length includes the junk
  assert.throws(() => changeWitness(extra), /trailing compressed data/)
  assert.throws(() => changeWitness(scalar.payload.document), /expected a change chunk/)
  assert.throws(() => changeWitness(""), /unexpected end of data/)
  for (const bad of ["0", raw.toString("hex") + "zz", raw.toString("hex").toUpperCase()])
    assert.throws(() => changeWitness(bad), /invalid hex or size/)
})
