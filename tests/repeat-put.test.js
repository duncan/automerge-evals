import assert from "node:assert/strict"
import test from "node:test"
import { chunk, documentBody } from "../runner/format.js"
import { putVectors } from "../runner/put-vectors.js"
import { checkPutBatch, putRoute } from "../runner/repeat-put.js"

const vectors = putVectors(42)
const v = vectors.find(v => v.id === "equal-winner")
const narrow = ["register-root-bool@1", "register-document-root-bool@1"]
const core = ["core@1", "binary@1", "changes@1", "conflicts@1"]
const peers = { candidate: "candidate", rust: "rust", profile: "register-documents" }

test("exact batch allows the delayed sibling anywhere after its parent and before its consumer", () => {
  const [base, left, right, resolution, late, next] = v.continued.batch
  checkPutBatch(v.continued, [base, late, right, left, resolution, next])
  for (const invalid of [
    [late, base, left, right, resolution, next], [base, left, resolution, right, late, next],
    [base, left, right, resolution, next, late], [base, left, right, resolution, right, next],
    [base, left, right, resolution, late, next + "00"], [base, left, right, late, next],
  ]) assert.throws(() => checkPutBatch(v.continued, invalid), /difference/)
})

// Synthetic documents let these scheduling controls run without executables.
function document({ transactions: tx, observation: { heads } }) {
  const actors = [...new Set(tx.map(t => t.actor))].sort()
  const index = h => tx.findIndex(t => t.hash === h)
  const changes = tx.map(t => ({ actor: actors.indexOf(t.actor), seq: t.seq, maxOp: t.start, deps: t.deps.map(index) }))
  const ops = tx.filter(t => t.action === "put").map(t => ({
    key: t.key, id: [actors.indexOf(t.actor), t.start], meta: t.value.bool === undefined ? 0 : t.value.bool ? 2 : 1,
    links: tx.filter(next => next.pred.includes(`${t.start}@${t.actor}`)).map(next => [actors.indexOf(next.actor), next.start]),
  })).sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)) || a.id[1] - b.id[1] || a.id[0] - b.id[0])
  return chunk(0, documentBody(changes, ops, { actors, heads, index: heads.map(index) })).toString("hex")
}

function simulate(vector, inject = () => {}) {
  const cuts = [vector.before, vector.after, vector.joined, vector.continued]
  const docs = cuts.map(document)
  const processes = []
  async function session(role, callback) {
    const calls = []
    processes.push({ role, calls })
    let bytes = [], actor
    return callback({ capabilities: role === "candidate" ? narrow : core, call: async request => {
      const { op, data, since } = request
      calls.push(request)
      if (op === "create" || op === "load") actor = request.actor
      if (op === "load") bytes = [...cuts[docs.indexOf(data)].batch]
      if (op === "apply") bytes.push(...data)
      if (op === "edit") {
        const next = bytes.includes(vector.late) ? 3 : 1
        assert.equal(actor, next === 3 ? vector.continueActor : vector.actor)
        assert.deepEqual(request.do, next === 3 ? vector.continueEdit : vector.edit)
        bytes.push(...cuts[next].batch.slice(cuts[next - 1].batch.length))
      }
      let reply = null
      const i = cuts.findIndex(c => c.batch.length === bytes.length && c.batch.every(b => bytes.includes(b)))
      if (op === "inspect") reply = cuts[i].observation
      if (op === "save") reply = docs[i]
      if (op === "changes") {
        const prev = cuts.find(c => JSON.stringify(c.observation.heads) === JSON.stringify(since))
        if (since.length) assert.ok(prev)
        reply = bytes.filter(b => !prev?.batch.includes(b))
      }
      return inject({ op, since, i, reply, role }) ?? reply
    } })
  }
  return { session, processes }
}

test("both writers, isolated carriers and opposite change delivery orders", async () => {
  for (const vector of vectors) for (const carrier of ["changes", "document"]) for (const writer of ["candidate", "rust"]) {
    const { session, processes } = simulate(vector)
    const reader = writer === "candidate" ? "rust" : "candidate"
    const r = await putRoute(peers, vector, carrier, writer, reader, session)
    assert.equal(r.status, "passed", `${vector.id} ${r.stage} ${r.error}`)
    const delta = vector.after.batch.slice(vector.before.batch.length)
    assert.deepEqual(r.after, delta)
    assert.deepEqual(r.continued, vector.continued.batch.slice(-1))
    const payloads = processes.map(p => p.calls.filter(req => req.data !== undefined).map(req => req.data))
    if (carrier === "document") {
      assert.deepEqual(processes.map(p => p.role), [reader, writer, reader, writer])
      assert.deepEqual(payloads, [[vector.before.batch], [r.saves.before], [r.saves.after, [vector.late]], [r.saves.continued]])
    } else {
      assert.deepEqual(processes.map(p => p.role), [writer, reader, writer])
      const extra = delta.length ? [delta] : []
      assert.deepEqual(payloads, [[vector.before.batch], [vector.before.batch, [vector.late], ...extra],
        [vector.before.batch, ...extra, [vector.late], r.continued]])
    }
  }
})

for (const [name, fault, step] of [
  ["drops selective delete", ({ i, since }) => i === 1 && since?.length ? [] : undefined, "after:delta"],
  ["loses winner", ({ i, op, reply }) => i === 2 && op === "inspect" ? { ...reply, conflicts: {} } : undefined, "joined:inspect"],
  ["stale save", ({ i, op }) => i === 1 && op === "save" ? document(v.before) : undefined, "after:witness"],
  ["wrong return delta", ({ i, since }) => i === 3 && since?.length ? [v.late] : undefined, "continued:delta"],
  ["wrong final state", ({ i, role, op }) => i === 3 && role === "candidate" && op === "inspect" ? v.before.observation : undefined, "continued:inspect"],
]) test(`reject ${name}`, async () => {
  const result = await putRoute(peers, v, "document", "candidate", "rust", simulate(v, fault).session)
  assert.equal(result.status, "failed")
  assert.ok(result.stage.endsWith(step), result.stage)
})
