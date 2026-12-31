import test from "node:test"
import assert from "node:assert/strict"
import { exchangeRoute, verifySave } from "../runner/exchange.js"
import { exchangeVectors } from "../runner/exchange-vectors.js"
import { history } from "../runner/read-vectors.js"

const [chain, remapped, resumed, seeded] = exchangeVectors(42)
const peers = { candidate: "candidate", javascript: "javascript", rust: "rust" }

// Test the scheduler, not a real writer. Serve independently checked prefixes
// from a table. Require delivery of the actual save (no optional indices), not
// the generator's indexed encoding. Never infer a successful exchange from this.
function simulation(vector, modify = () => {}) {
  const { transactions, prefixes } = vector
  const sessions = []
  const saves = prefixes.map((p, i) => i ? history(transactions.slice(0, i + 1)).document({ index: [] }) : p.document)
  async function session(role, callback) {
    const id = sessions.length
    const requests = []
    sessions.push({ role, requests })
    let index = -1, actor
    async function call(request) {
      requests.push(request)
      const { op, data } = request
      if (op === "create" || op === "load") actor = request.actor
      let result = null
      if (op === "load") {
        index = saves.indexOf(data)
        assert.notEqual(index, -1)
      } else if (op === "apply") {
        const prior = index
        index += data.length
        assert.deepEqual(data, prefixes[index].batch.slice(prior + 1))
        if (prior >= 0) assert.equal(data.length, 1)
      } else if (op === "edit") {
        const tx = transactions[++index]
        assert.equal(actor, tx.actor)
        assert.deepEqual(request.do, tx.sets.map(([key, bool]) => ["put", [key], { bool }]))
      } else if (op === "inspect") result = prefixes[index].observation
      else if (op === "save") result = saves[index]
      else if (op === "changes") {
        if (request.since.length) assert.deepEqual(request.since, prefixes[index - 1].observation.heads)
        result = request.since.length ? prefixes[index].batch.slice(-1) : prefixes[index].batch
      } else assert.ok(["reset", "create"].includes(op))
      return modify({ id, index, request, result }) ?? result
    }
    return callback({ call, capabilities: role === "candidate" ? ["exchange-root-bool@1"] : ["core@1", "binary@1", "changes@1"] })
  }
  return { session, sessions }
}

for (const vector of [chain, remapped, resumed, seeded]) test(`all delivery boundaries: ${vector.id}`, async () => {
  for (let bits = 0; bits < 8; bits++) {
    const route = [1, 2, 4].map(bit => bits & bit ? "document" : "batch")
    const { session, sessions } = simulation(vector)
    const result = await exchangeRoute(peers, vector, route, session)
    assert.equal(result.status, "passed", JSON.stringify(result))
    assert.deepEqual(sessions.map(s => s.role), ["candidate", "javascript", "rust", ...Array(4).fill("candidate"), ...Array(3).fill("rust")])
    sessions.forEach(({ requests }, i) => {
      const batch = route[i] === "batch"
      assert.equal(requests[0].op, "reset")
      assert.equal(requests[1].op, batch ? "create" : "load")
      assert.equal(requests.filter(r => r.op === "load").length, batch ? 0 : 1)
      assert.equal(requests.filter(r => r.op === "apply").length, Number(batch) + ([2, 1][i] ?? 0))
      assert.equal(requests.filter(r => r.op === "edit").length, Number(i < 3))
      if (i >= 3) assert.equal(requests[1].data, result.saves[["candidate:edit", "candidate:J", "javascript:edit", "rust:edit", "candidate:edit", "candidate:J", "candidate:R"][i - 3]])
    })
  }
})

for (const [label, modify] of [
  ["different actor with identical state", ({ id, index, request }) => {
    if (!id && index === 1 && request.op === "inspect") return remapped.prefixes[1].observation
  }],
  ["wrong exported extension", ({ index, request }) => {
    if (index === 1 && request.op === "changes") return remapped.prefixes[1].batch
  }],
  ["valid but wrong save", ({ index, request }) => {
    if (index === 1 && request.op === "save") return remapped.prefixes[1].document
  }],
  ["full history instead of J", ({ index, request }) => {
    if (index === 2 && request.since?.length) return chain.prefixes[2].batch
  }],
  ["lost R in final inspection", ({ id, index, request }) => {
    if (id === 1 && index === 3 && request.op === "inspect") return chain.prefixes[2].observation
  }],
  ["peer rejects final save accepted by the semantic decoder", ({ id, request }) => {
    if (id === 9 && request.op === "load") throw Object.assign(Error("load rejected"), { status: "failed" })
  }],
  ["fresh reader cannot reopen", ({ id, request }) => {
    if (id === 6 && request.op === "inspect") return chain.prefixes[0].observation
  }],
]) test(`refuse ${label}`, async () => {
  const { session } = simulation(chain, modify)
  const result = await exchangeRoute(peers, chain, ["batch", "batch", "batch"], session)
  assert.equal(result.status, "failed")
})

test("refuse malformed documents even if the batch is correct", () => {
  assert.throws(() => verifySave(chain.prefixes[0], "00"), /invalid/)
})

test("idle parent death is attributed to that session and nested work drains before return", async () => {
  const { session } = simulation(chain)
  let die, drained = false
  const died = new Promise((_, reject) => { die = reject })
  async function interrupted(role, callback) {
    if (role === "candidate") return Promise.race([died, session(role, callback)])
    die(Object.assign(Error("idle: unexpected EOF"), { status: "failed", op: "idle" }))
    await new Promise(resolve => setImmediate(resolve))
    try { return await session(role, callback) } finally { drained = true }
  }
  const result = await exchangeRoute(peers, chain, ["batch", "document", "batch"], interrupted)
  assert.equal(result.status, "failed")
  assert.equal(result.session, "candidate")
  assert.equal(result.stage, "javascript:open")
  assert.equal(drained, true)
  assert.deepEqual(Object.keys(result.saves), ["candidate:edit"])
})
