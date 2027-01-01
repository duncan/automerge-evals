import assert from "node:assert/strict"
import test from "node:test"
import { listRoute, listChanges } from "../runner/list-changes.js"
import { listEdit, listCut, listVectors } from "../runner/list-model.js"

const vectors = listVectors(42)
const peers = { candidate: "candidate", rust: "rust", profile: "lists" }
const core = ["core@1", "list@1", "changes@1", "conflicts@1"]
const narrow = ["root-list-null-bool@1"]

// Each process can import only the base and changes previously seen in a
// live edit delta. No storage shared across processes other than that inbox.
function harness(v, inject = () => {}) {
  const inbox = new Map(v.base.map(tx => [tx.bytes, tx]))
  const processes = []
  async function session(role, visit) {
    const process = { role, edits: [], deliveries: [], reads: [] }
    processes.push(process)
    let history = [], before
    await visit({ capabilities: role === "candidate" ? narrow : core, call: async request => {
      const { op, actor, data, since } = request
      let reply = null
      if (op === "create") {
        assert.equal(process.actor, undefined)
        process.actor = actor
      } else if (op === "apply") {
        process.deliveries.push(data)
        for (const bytes of data) {
          assert.ok(inbox.has(bytes))
          assert.ok(!history.includes(inbox.get(bytes)))
          history.push(inbox.get(bytes))
        }
      } else if (op === "edit") {
        assert.equal(request.do.length, 1)
        const [edit] = request.do
        process.edits.push(edit)
        before = history
        history = listEdit(before, process.actor, edit)
      } else if (op === "inspect") {
        reply = listCut(history).observation
        process.reads.push(reply)
      } else if (op === "changes") {
        if (since.length) {
          assert.deepEqual(since, listCut(before).observation.heads)
          const delta = history.slice(before.length)
          for (const tx of delta) inbox.set(tx.bytes, tx)
          reply = delta.map(tx => tx.bytes)
          before = undefined
        } else reply = listCut(history).batch
      } else assert.equal(op, "reset")
      return inject({ ...process, op, since, reply }) ?? reply
    } })
  }
  return { processes, session }
}

test("three live authors, staged join, fresh right-first import and both returns", async () => {
  assert.equal(vectors.length, 10)
  for (const v of vectors) for (const [a, b] of [["candidate", "rust"], ["rust", "candidate"]]) {
    const { session, processes } = harness(v)
    const r = await listRoute(peers, v, "fork", a, b, session)
    assert.equal(r.status, "passed", `${v.id} ${r.stage}: ${r.error}`)
    const base = v.base.map(tx => tx.bytes)
    assert.deepEqual(processes.map(p => [p.role, p.actor, p.edits, p.deliveries]), [
      [a, "bb", [...v.left, v.next], [base, ...r.right.map(bytes => [bytes]), r.last, r.fresh]],
      [b, v.rightActor, [...v.right, v.last], [base, r.left, r.next, r.fresh]],
      [a, "bc", [v.fresh], [[...base, ...r.right, ...r.left, ...r.next, ...r.last]]],
    ])
    for (const p of processes) {
      assert.equal(p.reads.length, p.edits.length + p.deliveries.length)
      assert.deepEqual(p.reads.at(-1), processes[2].reads.at(-1))
    }
    if (v.id === "late-tombstones") {
      const states = processes[0].reads.slice(2, 6).map(o => o.state["a/~"].list.map(x => x.bool ?? null))
      assert.deepEqual(states, [[null], [null, true], [null, true, false], [null, false, true, false]])
    }
  }
})

for (const [id, fault, inject] of [
  ["both-delete", "spurious repeated put", p => p.actor === "bb" && p.since?.length && !p.reply.length ? ["00"] : undefined],
  ["equal-puts", "lost equal conflict", p => {
    if (p.op === "inspect" && p.reply.conflicts["/a~1~0/1"]) return { ...p.reply, conflicts: {} }
  }],
  ["different-puts", "pointer stayed behind", p => {
    if (p.op === "inspect" && p.reply.conflicts["/a~1~0/1"]) return { ...p.reply, conflicts: { "/a~1~0/0": p.reply.conflicts["/a~1~0/1"] } }
  }],
  ["shifted-replace", "counted a deleted slot", p => {
    const pair = p.op === "inspect" && p.reply.conflicts["/a~1~0/0"]
    if (pair) return { ...p.reply, conflicts: { "/a~1~0/1": pair } }
  }],
  ["shifted-replace", "retained a loser after a novel put", p => {
    if (p.actor === "bb" && p.op === "inspect" && p.edits.length === 3) {
      return { ...p.reply, conflicts: { "/a~1~0/0": { "4@0100": { bool: false }, "6@bb": { null: null } } } }
    }
  }],
  ["late-tombstones", "wrong intermediate order", p => {
    if (p.actor === "bb" && p.op === "inspect" && p.reads.length === 4) return { ...p.reply, state: {} }
  }],
  ["counter-first", "fresh import reordered before dependencies", p => p.actor === "bc" && p.since?.length === 0 ? p.reply.toReversed() : undefined],
  ["put-delete", "bad fresh edit", p => p.actor === "bc" && p.since?.length ? [] : undefined],
  ["empty-middle", "stale return export", p => p.actor === "bb00" && p.deliveries.length === 4 && p.since?.length === 0 ? p.reply.slice(0, -1) : undefined],
]) test(`list route rejects ${fault}`, async () => {
  const v = vectors.find(v => v.id === id)
  const result = await listRoute(peers, v, "fork", "candidate", "rust", harness(v, inject).session)
  assert.equal(result.status, "failed", result.error)
})

test("neither a map profile nor a partial core profile promises list exchange", async () => {
  for (const capabilities of [["nested-maps@1", "register-histories@1"], ...core.map(c => core.filter(x => x !== c))]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const report = await listChanges("control", { command, version: "1" }, 42)
    assert.equal(report.status, "unsupported")
    assert.deepEqual(report.results, [])
  }
})
