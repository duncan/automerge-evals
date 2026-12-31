import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { inspectFile } from "../runner/format.js"
import { persistenceVectors, registerVectors } from "../runner/register-vectors.js"

const vectors = persistenceVectors(42)

test("seed 42 pins the original register JSON and all nine continued tips", () => {
  assert.equal(createHash("sha256").update(JSON.stringify(registerVectors(42))).digest("hex"),
    "21fd45591e4474d3b8310973b1a3d85958ae87f2f77610c884bc426a9bed244d")
  assert.deepEqual(vectors.map(v => v.continued.observation.heads), [
    ["eeea69cd65b81a389f2c399b0cbe32327e24f1b99af2394db6cf0696c1276f35"],
    ["94a744bdb9f07b3ce2d39aeae004a30dc26c649b24ce10ad1d91dd2b837d4b4f"],
    ["fd96529e80b630c1ec9aee6fbe76c7a78f8d716caad395b2287338bc94a76e03"],
    ["c49e223fdddbe6ceb9ac54df29bcb822cfb948ab63a4ae0ed396fcab933e560c"],
    ["64795ddf4d8118630dbc5b309e2c67267bde8933d77110bfba7913ec08608760"],
    ["eca107b993ef9484560078ed711dd7ccc99a4002b8d76a57647876a33c4bc0d5"],
    ["047d0e0aa221d5ff5da15cb79ee0c67908828a153df03a9d8aed1ff600725483"],
    ["434f9c38ec490668e73e9e3e8f9277c4fc93af28abcf92e55f1d86371e5ad23a"],
    ["43275ecc79e6a23da5707f1a19c63b8b762519dfbf243355467bb97beed1b480"],
  ])
})

test("only the fifth transaction extends each original history, including after deletion", () => {
  for (const seed of [0, 42, 0x7fffffff]) {
    const original = registerVectors(seed)
    persistenceVectors(seed).forEach(({ continued, continueEdit, continueActor, transactions, ...rest }, i) => {
      assert.deepEqual({ ...rest, transactions: transactions.slice(0, 4) }, original[i])
      assert.equal(transactions.length, 5)
      const [resolution, next] = transactions.slice(3)
      const { key } = resolution
      const before = rest.resolved.observation
      const value = { bool: !before.state[key]?.bool }
      const pred = resolution.action === "del" ? [] : [`${resolution.start}@${resolution.actor}`]
      assert.equal(continueActor, "ee")
      assert.deepEqual(continueEdit, [["put", [key], value]])
      assert.deepEqual(next, {
        actor: "ee", seq: 1, start: resolution.start + 1, key, action: "put", value,
        pred, deps: [resolution.hash], hash: next.hash,
      })
      assert.equal(continued.batch.length, 5)
      assert.deepEqual(continued.batch.slice(0, 4), rest.resolved.batch)
      assert.deepEqual(continued.observation, {
        state: { ...before.state, [key]: value }, objects: {}, conflicts: {}, heads: [next.hash],
        graph: { ...before.graph, [next.hash]: [resolution.hash] }, actors: { ...before.actors, [next.hash]: "ee" },
      })
    })
  }
})

test("continued chunks encode the exact actor table and only the surviving assignment", () => {
  for (const v of vectors) {
    const [resolution, next] = v.transactions.slice(3)
    const bytes = Buffer.from(v.continued.batch[4], "hex")
    const { broken, chunks } = inspectFile(bytes)
    assert.deepEqual(broken, new Set())
    assert.equal(chunks.length, 1)
    const { columns, ...header } = chunks[0]
    assert.deepEqual(header, { kind: "change", hash: next.hash, actor: "ee", seq: 1, deps: [resolution.hash], trailing: 0 })

    // These small changes use one-byte lengths, counters and actor indices.
    const put = resolution.action === "put"
    const actor = Buffer.from(resolution.actor, "hex")
    const prefix = Buffer.from([
      1, ...Buffer.from(resolution.hash, "hex"), 1, 0xee, 1, next.start, 0, 0,
      ...(put ? [1, actor.length, ...actor] : [0]),
    ])
    assert.equal(bytes[9], bytes.length - 10)
    assert.deepEqual(bytes.subarray(10, 10 + prefix.length), prefix)
    assert.deepEqual(columns.get(21), [Buffer.from(resolution.key).toString("hex")])
    assert.deepEqual(columns.get(66), [1])
    assert.deepEqual(columns.get(86), [next.value.bool ? 2 : 1])
    assert.deepEqual(columns.get(112), [put ? 1 : 0])
    assert.deepEqual(columns.get(113), put ? [1] : [])
    assert.deepEqual(columns.get(115), put ? [resolution.start] : [])
  }
})
