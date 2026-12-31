import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { exchangeVectors } from "../runner/exchange-vectors.js"
import { reconstructBatch, reconstructDocument } from "../runner/read-reconstruction.js"

const head = p => p.observation.heads[0]
const lastChange = p => p.trace[head(p)]

test("exchange starts from the Rust carriers and extends one change at a time on both routes", () => {
  const fixture = JSON.parse(readFileSync(new URL("../fixtures/atomic-02-null-bool.json", import.meta.url)))
  const vectors = exchangeVectors(42)
  assert.deepEqual(vectors.map(v => v.id), ["chain", "actor-order", "resume", "seeded-42"])
  for (const { transactions, prefixes } of vectors) {
    assert.equal(prefixes.length, 4)
    assert.equal(transactions.length, 4)
    assert.deepEqual(prefixes[0].observation, fixture.observation)
    assert.equal(prefixes[0].document, fixture.payload.document)
    assert.deepEqual(prefixes[0].batch, fixture.payload.changes)
    for (const [i, prefix] of prefixes.entries()) {
      const { document, batch, observation, trace } = prefix
      assert.deepEqual(reconstructDocument(document), { observation, trace })
      assert.deepEqual(reconstructBatch(batch), { observation, trace })
      assert.equal(observation.heads.length, 1)
      assert.deepEqual(batch, [...(prefixes[i - 1]?.batch ?? []), lastChange(prefix).bytes])
      assert.deepEqual(lastChange(prefix).deps, prefixes[i - 1]?.observation.heads ?? [])
      assert.deepEqual(lastChange(prefix).ops.map(op => [op.key, Object.values(op.value)[0]]), transactions[i].sets)
    }
  }
})

test("fixed variants isolate actor table insertion and transitive actor resumption", () => {
  const [fixed, reordered, resumed] = exchangeVectors(0)
  assert.deepEqual(fixed.prefixes.slice(1).map(head), [
    "0932e135b0b5b9a9550ca1d7623e14cacfd66f617e6ddb8ed359fb108ab638a0",
    "9b271d74c5dc6db0ffe513cfa1e63ddf2ba25c00fe1ac3b1601910535cfd7328",
    "75e3a02c5a470621e9d37f13fc348183dfcd1166d3bf92cb401b2391cc1cf9b2",
  ])
  assert.deepEqual(reordered.transactions, fixed.transactions.with(1, { ...fixed.transactions[1], actor: "00" }))
  assert.deepEqual(resumed.transactions, fixed.transactions.with(3, { ...fixed.transactions[3], actor: "aa", seq: 2 }))
  assert.deepEqual(resumed.prefixes.slice(0, 3), fixed.prefixes.slice(0, 3))
  assert.equal(lastChange(resumed.prefixes[3]).ops[0].id, "6@aa")
})

test("seeded exchange replays a two-put S in operation order, advancing J and R counters", () => {
  const vectors = exchangeVectors(42)
  assert.deepEqual(exchangeVectors(42), vectors)
  const other = exchangeVectors(0x7fffffff)
  assert.deepEqual(other.slice(0, 3), vectors.slice(0, 3))
  const { transactions, prefixes } = vectors[3]
  for (const i of [1, 2, 3]) {
    assert.notEqual(transactions[i].actor, other[3].transactions[i].actor)
    assert.notDeepEqual(transactions[i].sets, other[3].transactions[i].sets)
  }
  const [first, second] = lastChange(prefixes[1]).ops
  assert.ok(first.key > second.key)
  assert.equal(first.key.codePointAt(0), 0xfeff) // key data, not a transport BOM
  assert.deepEqual(prefixes.map(p => lastChange(p).start), ["1", "4", "6", "7"])
  for (const bad of [-1, 0x80000000, 1.5, "42", NaN]) assert.throws(() => exchangeVectors(bad), RangeError)
})
