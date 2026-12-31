import assert from "node:assert/strict"
import { test } from "node:test"
import { chunk, documentBody } from "../runner/format.js"
import { documentRoute, registerDocuments } from "../runner/register-documents.js"
import { persistenceVectors } from "../runner/register-vectors.js"

// A table-driven scheduling control. Each process knows its local state only
// through messages; generated replies are not evidence for a real adapter.
const v = persistenceVectors(42).find(x => x.id === "equal-values")
const peers = { candidate: "candidate", rust: "rust", profile: "register-documents" }
const narrow = ["register-root-bool@1", "register-document-root-bool@1"]
const core = ["core@1", "binary@1", "changes@1", "conflicts@1"]
function save(key) {
  const n = v[key].batch.length
  const actors = ["aa", "bb", "bb00", "dd", "ee"].slice(0, n)
  const changes = [
    { actor: 0, seq: 1, maxOp: 1 }, { actor: 2, seq: 1, maxOp: 2, deps: [0] },
    { actor: 1, seq: 1, maxOp: 2, deps: [0] }, { actor: 3, seq: 1, maxOp: 3, deps: [1, 2] },
    { actor: 4, seq: 1, maxOp: 4, deps: [3] },
  ].slice(0, n)
  const links = n >= 4 ? [[3, 3]] : []
  const rows = [
    { key: "x", id: [0, 1], meta: 1, links: [[1, 2], [2, 2]] },
    { key: "x", id: [1, 2], meta: 2, links }, { key: "x", id: [2, 2], meta: 2, links },
  ]
  if (n === 5) rows.push({ key: "x", id: [4, 4], meta: 2 })
  return chunk(0, documentBody(changes, rows, { actors, heads: v[key].observation.heads, index: [] })).toString("hex")
}
const saves = Object.fromEntries(["joined", "resolved", "continued"].map(k => [k, save(k)]))

function simulate(inject = () => {}) {
  const processes = []
  async function session(role, callback) {
    const i = processes.length
    const calls = []
    processes.push({ role, calls })
    let key
    async function call(request) {
      calls.push(request)
      const { op, data } = request
      let result = null
      if (op === "load") {
        key = Object.keys(saves).find(k => saves[k] === data)
        assert.ok(key)
      } else if (op === "apply") {
        assert.equal(i, 0)
        assert.equal(data.length, 1)
        key = !key ? "base" : key === "base" ? (data[0] === v.left.batch[1] ? "left" : "right") : "joined"
      } else if (op === "edit") {
        assert.deepEqual(request.do, key === "joined" ? v.resolve : v.continueEdit)
        key = key === "joined" ? "resolved" : "continued"
      } else if (op === "inspect") result = v[key].observation
      else if (op === "save") result = saves[key]
      else if (op === "changes") {
        result = v[key].batch
        if (request.since.length) {
          assert.deepEqual(request.since, v[key === "resolved" ? "joined" : "resolved"].observation.heads)
          result = result.slice(-1)
        }
      } else assert.ok(["reset", "create"].includes(op))
      return inject(i, request, result) ?? result
    }
    return callback({ call, capabilities: role === "candidate" ? narrow : core })
  }
  return { session, processes }
}

test("separate processes load exact saves and never get the companion changes", async () => {
  for (const first of ["left", "right"]) for (const writer of ["candidate", "rust"]) {
    const reader = writer === "candidate" ? "rust" : "candidate"
    const { session, processes } = simulate()
    const result = await documentRoute(peers, v, first, writer, reader, session)
    assert.equal(result.status, "passed", JSON.stringify(result))
    assert.deepEqual(result.saves, saves)
    assert.deepEqual(processes.map(p => p.role), [writer, reader, writer, reader, writer, reader, writer])
    const order = first === "left" ? [0, 1, 2] : [0, 2, 1]
    assert.deepEqual(processes[0].calls.filter(r => r.op === "apply").map(r => r.data), order.map(i => [v.joined.batch[i]]))
    for (const [i, { calls }] of processes.slice(1).entries()) {
      assert.equal(calls[0].op, "reset")
      assert.deepEqual(calls.filter(r => r.data !== undefined), [{ op: "load", doc: "a",
        data: Object.values(saves)[i % 3], actor: [v.actor, v.continueActor][i] ?? "ffff" }])
      assert.equal(calls.filter(r => r.op === "edit").length, Number(i < 2))
    }
  }
})

for (const [label, index, op, wrong, stage] of [
  ["stale but valid save", 1, "save", saves.joined, "resolved:witness"],
  ["lost equal contender on load", 1, "inspect", v.left.observation, "joined:inspect"],
  ["changed bytes on reopen", 2, "changes", v.joined.batch, "resolved:changes"],
  ["stale final tip", 3, "inspect", v.resolved.observation, "continued:inspect"],
  ["self-reopen drops a delete", 5, "changes", v.joined.batch, "resolved:changes"],
]) test(`refuse ${label}`, async () => {
  const { session } = simulate((i, request) => i === index && request.op === op ? wrong : undefined)
  const result = await documentRoute(peers, v, "left", "candidate", "rust", session)
  assert.equal(result.status, "failed")
  assert.ok(result.stage.endsWith(stage), result.stage)
})

test("document, change, and conflict support must be jointly available", async () => {
  for (const capabilities of [[narrow[0]], [narrow[1]], ["exchange-root-bool@1"], core.filter(c => c !== "binary@1")]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const r = await registerDocuments("control", { version: "1", command }, 42)
    assert.equal(r.status, "unsupported")
    assert.deepEqual(r.results, [])
  }
})
