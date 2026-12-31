// Linear H → S → J → R histories. Build expectations from transactions, not
// from either carrier, then require both routes to reproduce each prefix.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { reconstructBatch, reconstructDocument } from "./read-reconstruction.js"
import { history } from "./read-vectors.js"

const chainHeads = [
  "3862fdf3ba3ad0e746308fa3e5ad2d91ce458c47a229d1478cb6cbb00925585f",
  "0932e135b0b5b9a9550ca1d7623e14cacfd66f617e6ddb8ed359fb108ab638a0",
  "9b271d74c5dc6db0ffe513cfa1e63ddf2ba25c00fe1ac3b1601910535cfd7328",
  "75e3a02c5a470621e9d37f13fc348183dfcd1166d3bf92cb401b2391cc1cf9b2",
]

function pinnedBase() {
  const bytes = readFileSync(new URL("../fixtures/atomic-02-null-bool.json", import.meta.url))
  assert.equal(createHash("sha256").update(bytes).digest("hex"),
    "9b837e2c35324afde16f4dd8d552b094f813120da36701f9b24d8fb4f0f77d1d", "atomic-02-null-bool fixture digest")
  return JSON.parse(bytes)
}

function chain({ s = "bb", j = "cc", r = "dd", puts = [["b", true]], jKey = "c", rKey = "r" } = {}) {
  return [
    { actor: "aa", seq: 1, start: 1, parents: [], sets: [["n", null], ["f", false], ["t", true]] },
    { actor: s, seq: 1, start: 4, parents: [0], sets: puts },
    { actor: j, seq: 1, start: 4 + puts.length, parents: [1], sets: [[jKey, false]] },
    { actor: r, seq: r === "aa" ? 2 : 1, start: 5 + puts.length, parents: [2], sets: [[rKey, true]] },
  ]
}

function seeded(seed) {
  const bytes = createHash("sha256").update(`exchange-v1:${seed}`).digest()
  const label = offset => bytes.subarray(offset, offset + 2).toString("hex")
  // Distinct prefixes prevent collisions for every seed. The two S assignments
  // are in reverse document key order but belong to one uncompressed change.
  return chain({
    s: "10" + label(0), j: "90" + label(2), r: "50" + label(4),
    puts: [["\ufeffz" + label(6), true], ["a" + label(8), false]],
    jKey: "c" + label(10), rKey: "r" + label(12),
  })
}

export function exchangeVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  const base = pinnedBase()
  function vector(id, transactions) {
    const prefixes = transactions.map((_, i) => {
      const h = history(transactions.slice(0, i + 1))
      const expected = { observation: h.observation, trace: h.trace }
      const batch = [...base.payload.changes, ...h.batch.slice(1)]
      const document = i === 0 ? base.payload.document : h.document()
      if (i === 0) assert.deepEqual(h.observation, base.observation)
      assert.deepEqual(reconstructBatch(batch), expected, `${id} prefix ${i + 1} batch`)
      assert.deepEqual(reconstructDocument(document), expected, `${id} prefix ${i + 1} document`)
      return { ...expected, batch, document }
    })
    return { id, transactions, prefixes }
  }
  const fixed = vector("chain", chain())
  assert.deepEqual(fixed.prefixes.map(p => p.observation.heads), chainHeads.map(hash => [hash]))
  return [fixed, vector("actor-order", chain({ s: "00" })), vector("resume", chain({ r: "aa" })),
    vector(`seeded-${seed}`, seeded(seed))]
}
