// Version 1: a seeded fork and join. Recipe parents index earlier transactions
// in that schedule, so every prefix can be replayed without running the generator.
import { createHash } from "node:crypto"
import { history } from "./read-vectors.js"

export function readCorpus(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  if (Object.is(seed, -0)) seed = 0
  const bytes = createHash("sha256").update(`read-corpus-v1:${seed}`).digest()
  const label = bytes.subarray(0, 6).toString("hex")
  // Both siblings insert before the original actor in the document table.
  const actor = (rank, offset) => rank + bytes.subarray(offset, offset + 6).toString("hex")
  const values = [null, false, true]
  const tag = i => values[bytes[i] % 3]
  const base = {
    actor: actor("fe", 6), start: 1, seq: 1, parents: [],
    sets: [
      // Reverse UTF-8 order; keep canonically equivalent spellings distinct too.
      ["\u{10000}", true], ["\ue000", false], ["é", null], ["e\u0301", true],
      [`${label}/${"界".repeat(40 + bytes[24] % 40)}`, tag(25)],
    ],
  }
  // A legal counter gap keeps the corpus small while crossing the ULEB boundary.
  const start = 128 + bytes[26]
  const left = {
    actor: actor("10", 12), seq: 1, start, parents: [0],
    sets: Array.from({ length: 2 + bytes[27] % 6 }, (_, i) => [`${i}/${label}`, tag(28)]),
  }
  const right = {
    actor: actor("80", 18), seq: 1, start, parents: [0],
    sets: [[`${label}~`, tag(29)], [`${label}/`, tag(30)]],
  }
  const join = {
    actor: base.actor, seq: 2, start: start + Math.max(left.sets.length, right.sets.length),
    parents: [1, 2], sets: [[label, tag(31)]],
  }
  const recipe = [
    { order: "left-first", transactions: [base, left, right, join] },
    { order: "right-first", transactions: [base, right, left, join] },
  ]
  const vectors = []
  for (const { order, transactions } of recipe) {
    // Emit the common empty and base prefixes only once.
    for (let n = order === "left-first" ? 0 : 2; n <= transactions.length; n++) {
      const id = `corpus-v1-${seed}-${order}-${n}`
      const { observation, trace, document, batch } = history(transactions.slice(0, n))
      const common = { id, expected: "valid", observation, trace }
      vectors.push({ ...common, route: "document", data: document() }, { ...common, route: "batch", data: batch })
    }
  }
  return { version: 1, seed, recipe, vectors }
}
