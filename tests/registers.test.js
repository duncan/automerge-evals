import test from "node:test"
import assert from "node:assert/strict"
import { registerVectors } from "../runner/register-vectors.js"
import { registerRoute, registers, checkRegisterBatch } from "../runner/registers.js"

const peers = { candidate: "candidate", rust: "rust", javascript: "javascript", profile: "register" }
const cases = registerVectors(42)
const vector = id => cases.find(v => v.id === id)

// Deliberately return generated witnesses. This tests the judge, not a writer.
function simulate(v, inject = () => {}) {
  const processes = []
  async function session(role, callback) {
    const writer = processes.length === 0
    const received = []
    processes.push({ role, received })
    let current
    async function call(request) {
      let reply = null
      if (request.op === "apply") {
        assert.equal(request.data.length, 1)
        received.push(request.data[0])
        if (received.length === 1) {
          assert.equal(received[0], v.base.batch[0])
          current = v.base
        } else if (received.length === 2) current = received[1] === v.left.batch[1] ? v.left : v.right
        else if (received.length === 3) current = v.joined
        else {
          assert.equal(writer, false)
          current = v.resolved
        }
        checkRegisterBatch(current.batch, received)
      } else if (request.op === "edit") {
        assert.equal(writer, true)
        assert.equal(current, v.joined)
        assert.deepEqual(request.do, v.resolve)
        current = v.resolved
      } else if (request.op === "inspect") reply = structuredClone(current.observation)
      else if (request.op === "changes") {
        if (!request.since.length) reply = [...current.batch]
        else if (current === v.resolved) {
          assert.deepEqual(request.since, v.joined.observation.heads)
          reply = current.batch.slice(3)
        } else {
          assert.equal(current, v.joined)
          const left = request.since[0] === v.left.observation.heads[0]
          assert.deepEqual(request.since, (left ? v.left : v.right).observation.heads)
          reply = [(left ? v.right : v.left).batch[1]]
        }
      } else if (request.op === "create") assert.equal(request.actor, writer ? v.actor : "ffff")
      else assert.equal(request.op, "reset")
      return inject({ role, writer, current, request, reply }) ?? reply
    }
    return callback({ call, capabilities: role === "candidate" ? ["register-root-bool@1"] : ["core@1", "conflicts@1", "changes@1"] })
  }
  return { processes, session }
}

test("two fresh processes see opposite delivery orders and only the writer edits", async () => {
  for (const v of cases) for (const first of ["left", "right"]) for (const writer of ["candidate", "rust"]) {
    const { processes, session } = simulate(v)
    const reader = writer === "candidate" ? "rust" : "candidate"
    const r = await registerRoute(peers, v, first, writer, reader, session)
    assert.equal(r.status, "passed", JSON.stringify(r))
    assert.deepEqual(processes.map(p => p.role), [writer, reader])
    const [a, b] = processes.map(p => p.received)
    assert.equal(a[1], v[first].batch[1])
    assert.deepEqual(b, [a[0], a[2], a[1], v.resolved.batch[3]])
  }
})

test("permit either sibling permutation, never a duplicate, omission or dependency inversion", () => {
  const [base, l, r, end] = cases[0].resolved.batch
  const expected = [base, l, r, end]
  checkRegisterBatch(expected, [base, r, l, end])
  for (const batch of [[base, l, l, end], [base, l, end], [base, r, end, l], [r, base, l, end], [...expected, end]])
    assert.throws(() => checkRegisterBatch(expected, batch))
})

for (const [label, id, inject] of [
  ["drop equal-valued loser", "equal-values", ({ reply }) => { reply.conflicts = {} }],
  ["choose the larger actor instead of counter", "counter-gap", ({ reply }) => { reply.state.x = { null: null } }],
  ["choose actor length instead of bytes", "resume-winner", ({ reply }) => { reply.state.x = { bool: true } }],
  ["unescaped pointer", "different-values", ({ reply }) => { reply.conflicts = { "/a/~": Object.values(reply.conflicts)[0] } }],
  ["treat delete as visible null", "both-delete", ({ reply }) => { reply.state.x = { null: null } }],
  ["delete the concurrent survivor", "delete-put", ({ reply }) => { delete reply.state.x }],
  ["bad dependency", "distinct-keys", ({ reply }) => { reply.graph[reply.heads[0]] = [] }],
]) test(`reject ${label} even if all exported bytes match`, async () => {
  const v = vector(id)
  const { session } = simulate(v, args => {
    if (args.current === v.joined && args.request.op === "inspect") inject(args)
  })
  const r = await registerRoute(peers, v, "right", "candidate", "rust", session)
  assert.equal(r.status, "failed")
  assert.equal(r.stage, "candidate:join")
})

test("reject stale exports or a wrong returned delta despite correct inspection", async () => {
  const v = vector("different-delete")
  for (const stage of ["candidate:sibling-exports", "candidate:resolution-export", "rust:resolution-export"]) {
    const { session } = simulate(v, ({ request, role }) => {
      if (request.since?.length && stage === `${role}:${request.since.length === 1 ? "sibling-exports" : "resolution-export"}`)
        return v.base.batch
    })
    const r = await registerRoute(peers, v, "left", "candidate", "rust", session)
    assert.equal(r.status, "failed")
    assert.equal(r.stage, stage)
  }
})

test("neither the linear exchange profile nor conflict values alone qualify", async () => {
  for (const capabilities of [["exchange-root-bool@1"], ["core@1", "changes@1", "conflict-values@1"]]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const r = await registers("control", { version: "1", command }, 42)
    assert.equal(r.status, "unsupported")
    assert.deepEqual(r.results, [])
  }
})
