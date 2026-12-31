import assert from "node:assert/strict"
import test from "node:test"
import { inspectFile } from "../runner/format.js"
import { putVectors } from "../runner/put-vectors.js"

const vectors = putVectors(42)
const byId = Object.fromEntries(vectors.map(v => [v.id, v]))
const t = { bool: true }, f = { bool: false }, n = { null: null }

test("seed 42 continuation hashes pin complete put histories", () => {
  assert.equal(vectors.length, 11)
  assert.deepEqual(Object.fromEntries(vectors.map(v => [v.id, v.continued.observation.heads[0]])), {
    "singleton-null": "b37fe452cd5c152b8d1af14eb4f6f30f327ecdd404975502c6a971655e6ca179",
    "singleton-bool": "0ff4ce650fe294475da933d0168ef5c72f1f714288f4adcdee4849bca7b189e9",
    "put-winner": "b427fc941acd47ec939ace4ae6418693424b00421ca00271de16172791c0a2bb",
    "equal-winner": "416403d5f19917b0da9231e6d86b94c332e2bec1ad7a09069e9cce6cc6e3f29b",
    "put-loser": "d7dba3725f41b72a6f420bd0cca9cd0b6620882fae40acc9bee910760528681a",
    novel: "926c2a8e60ce201e809327a6bf95c7513071e76274edeb14ca654f962b737fa9",
    "three-way": "4995033ecd0eba36a04586bfb4f03d5efcc999c0938e9b7681b483f0670dee05",
    mixed: "5ec480fa8a88782765178c6928d5f0c40b99b562d2359518562756c00f3632bd",
    "resume-winner": "dcdeb73ea32221d45c486c4f0f0cd78fe788fff4dac59311d337b7101c442dc5",
    "counter-gap": "e7c5e5927729857bea168ca529fea8ec22c8bde7f71fcda01156af98cb6ae30d",
    "seeded-42": "7e960b8fba768cb57f0b7b12508ad1519d89c2aa0fb8d5e4be9b1da3f2825dd2",
  })
})

test("every cut describes its own prefix; one effective operation per chunk", () => {
  for (const { id, before, after, joined, continued, actor, late } of vectors) {
    const count = before.batch.length
    const delta = id.startsWith("singleton-") ? 0 : 1
    assert.equal(after.batch.length, count + delta)
    assert.deepEqual(joined.batch, [...after.batch, late])
    assert.equal(continued.batch.length, joined.batch.length + 1)
    for (const { batch, transactions, observation } of [before, after, joined, continued]) {
      assert.deepEqual(batch, continued.batch.slice(0, batch.length))
      assert.deepEqual(transactions, continued.transactions.slice(0, batch.length))
      assert.deepEqual(observation.graph, Object.fromEntries(transactions.map(tx => [tx.hash, tx.deps])))
      assert.deepEqual(observation.actors, Object.fromEntries(transactions.map(tx => [tx.hash, tx.actor])))
    }
    const [root, ...branches] = before.transactions
    assert.deepEqual(root.deps, [])
    const delayed = joined.transactions.at(-1)
    assert.ok(after.transactions.every(tx => tx.actor !== delayed.actor))
    for (const tx of [...branches, delayed]) {
      assert.deepEqual(tx.deps, [root.hash])
      assert.deepEqual(tx.pred, tx.key === root.key ? ["1@aa"] : [])
      if (tx.key === root.key) assert.notDeepEqual(tx.value, root.value)
    }
    assert.deepEqual(before.observation.heads, branches.map(tx => tx.hash).sort())
    const local = after.transactions.at(-1)
    if (delta) {
      assert.equal(local.actor, actor)
      assert.deepEqual(local.deps, before.observation.heads)
    }
    assert.deepEqual(after.observation.heads, [local.hash])
    assert.deepEqual(joined.observation.heads, [local.hash, delayed.hash].sort())
    continued.transactions.forEach((tx, i) => {
      const { broken, chunks } = inspectFile(Buffer.from(continued.batch[i], "hex"))
      assert.equal(broken.size, 0)
      assert.equal(chunks.length, 1)
      const { hash, columns } = chunks[0]
      assert.equal(hash, tx.hash)
      assert.deepEqual(columns.get(66), [tx.action === "del" ? 3 : 1])
      assert.deepEqual(columns.get(112), [tx.pred.length])
    })
  }
})

test("singleton puts leave both history and the next author sequence untouched", () => {
  for (const [id, value] of [["singleton-null", n], ["singleton-bool", f]]) {
    const v = byId[id]
    assert.deepEqual(v.edit, [["put", ["x"], value]])
    assert.deepEqual(v.before.observation.state, { x: value })
    assert.deepEqual(v.after, v.before)
    assert.deepEqual(v.joined.observation.conflicts["/x"]["2@bb"], value)
    assert.equal(v.continueActor, v.actor)
    assert.equal(v.continued.transactions.at(-1).seq, 1)
  }
})

test("putting the winner deletes only lower IDs, including equal-valued losers", () => {
  for (const [id, winner, losers, value] of [
    ["put-winner", "2@bb00", ["2@bb"], t],
    ["equal-winner", "2@bb00", ["2@bb"], t],
    ["three-way", "2@bc", ["2@bb", "2@bb00"], t],
    ["resume-winner", "2@02", ["2@0100"], t],
    ["counter-gap", "10@bb", ["2@bb00"], f],
  ]) {
    const v = byId[id]
    assert.deepEqual(v.edit, [["put", ["x"], value]])
    assert.deepEqual(v.before.observation.state, { x: value })
    const tx = v.after.transactions.at(-1)
    assert.equal(tx.action, "del")
    assert.deepEqual(tx.pred, losers)
    assert.equal(tx.start, id === "counter-gap" ? 11 : 3)
    assert.equal(tx.seq, id === "resume-winner" ? 2 : 1)
    assert.deepEqual(v.joined.observation.conflicts, { "/x": { [winner]: value, "2@cc": value === t ? f : t } })
  }
  assert.deepEqual(byId["three-way"].before.observation.conflicts, { "/x": { "2@bb": t, "2@bb00": f, "2@bc": t } })
})

test("loser, novel and mixed puts write one replacement targeting all candidates", () => {
  for (const id of ["put-loser", "novel", "mixed", "seeded-42"]) {
    const v = byId[id]
    const tx = v.after.transactions.at(-1)
    assert.equal(tx.action, "put")
    assert.deepEqual(tx.pred, id === "mixed" ? ["2@bb"] : ["2@bb", "2@bb00"])
    const [conflict] = Object.values(v.joined.observation.conflicts)
    assert.deepEqual(conflict[`3@${v.actor}`], tx.value)
  }
  assert.deepEqual(byId.mixed.edit, [["put", ["b"], n], ["put", ["x"], t]])
  assert.deepEqual(byId.mixed.before.observation.state, { b: n, x: f })
  assert.deepEqual(byId["put-loser"].after.observation.state, { x: f })
  assert.deepEqual(byId.novel.after.observation.state, { x: n })
})

test("late delivery exposes two distinct values and continuation replaces both IDs", () => {
  for (const v of vectors) {
    const tx = v.continued.transactions.at(-1)
    const { key, value } = tx
    const untouched = v.id === "mixed" ? { b: n } : {}
    assert.deepEqual(v.after.observation.state, { ...untouched, [key]: v.edit.at(-1)[2] })
    assert.deepEqual(v.after.observation.conflicts, {})
    const [conflict] = Object.values(v.joined.observation.conflicts)
    assert.equal(Object.keys(conflict).length, 2)
    const [a, b] = Object.values(conflict)
    assert.notDeepEqual(a, b)
    assert.notDeepEqual(value, a)
    assert.notDeepEqual(value, b)
    assert.deepEqual(tx.pred, Object.keys(conflict))
    assert.deepEqual(tx.deps, v.joined.observation.heads)
    assert.equal(tx.actor, v.continueActor)
    assert.deepEqual(v.continueEdit, [["put", [key], value]])
    assert.deepEqual(v.continued.observation.state, { ...untouched, [key]: value })
    assert.deepEqual(v.continued.observation.conflicts, {})
    assert.deepEqual(v.continued.observation.heads, [tx.hash])
  }
})

test("seeded keys and actors are reproducible over the 31-bit domain", () => {
  assert.deepEqual(putVectors(42), vectors)
  const other = putVectors(0).at(-1)
  assert.notEqual(other.actor, vectors.at(-1).actor)
  assert.notEqual(other.edit[0][1][0], vectors.at(-1).edit[0][1][0])
  assert.equal(putVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => putVectors(seed), RangeError)
})
