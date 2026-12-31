import assert from "node:assert/strict"
import test from "node:test"
import { isDeepStrictEqual } from "node:util"
import { modelHistory } from "../runner/history-model.js"
import { historySchedule } from "../runner/history-schedule.js"
import { historyRoute } from "../runner/register-histories.js"
import { document } from "./put-document.js"

const peers = { candidate: "candidate", rust: "rust", profile: "histories" }
const core = ["core@1", "binary@1", "changes@1", "conflicts@1"]
const schedule = historySchedule(42)
const { actors, steps } = schedule
const { final } = modelHistory(schedule)
const key = steps[0].edit[1][0]
const resume = { at: 0, edit: ["put", [key], { bool: !final.observation.state[key]?.bool }] }
const plan = modelHistory(schedule, resume)
const joined = document(final), continued = document(plan.final)

// Counters increase along dependency edges. Reverse ties so forwarding
// model bytes in creation order instead of the peer's export is detectable.
function exported({ transactions, batch }) {
  const counters = new Map(batch.map((b, i) => [b, transactions[i].start]))
  return batch.toReversed().sort((a, b) => counters.get(a) - counters.get(b))
}

function simulate(inject = () => {}) {
  const processes = [], events = [], sources = []
  let active = 0
  async function session(role, visit) {
    const process = { role, extra: [] }
    processes.push(process)
    active++
    let cut = plan.steps[0].before, event
    async function call({ op, actor, data, since, do: actions }) {
      let reply = null
      if (op === "create" || op === "load") {
        assert.equal(process.id, undefined, "one document per process")
        if (op === "create") {
          process.id = actors.indexOf(actor)
          assert.ok(process.id >= 0)
          sources[process.id] = process
        } else {
          assert.equal(actor, actors[0])
          assert.ok(data === joined || data === continued)
          process.id = data === joined ? "resume" : "return"
          cut = data === joined ? final : plan.final
        }
      } else if (op === "edit" || op === "apply") {
        const i = events.length
        const { at, from, edit } = steps[i] ?? resume
        const { before, after, delta } = plan.steps[i]
        assert.equal(process.id, i === steps.length ? "resume" : at)
        assert.equal(active, i === steps.length ? 1 : 3)
        assert.deepEqual(cut, before)
        if (edit) {
          assert.equal(op, "edit")
          assert.deepEqual(actions, [edit])
        } else {
          assert.equal(op, "apply")
          assert.deepEqual(data, sources[from].batch.filter(b => !before.batch.includes(b)))
          assert.deepEqual(data.toSorted(), delta.toSorted())
        }
        event = { before, delta, reads: [] }
        events.push(event)
        cut = after
      } else if (op === "inspect" || op === "changes") {
        const read = since ?? op
        // Track fresh loads and reads after the last live mutation separately.
        if (typeof process.id === "string" ? !event : events.length === steps.length) process.extra.push(read)
        if (event && event === events.at(-1)) event.reads.push(read)
        if (op === "inspect") reply = cut.observation
        else if (!since.length) reply = process.batch = exported(cut)
        else {
          assert.deepEqual(since, event.before.observation.heads)
          reply = exported(cut).filter(b => !event.before.batch.includes(b))
        }
      } else if (op === "save") {
        assert.ok(process.id === 0 || process.id === "resume")
        reply = document(cut)
      } else assert.equal(op, "reset")
      return inject({ op, since, reply, event, id: process.id }) ?? reply
    }
    try {
      const capabilities = role === "candidate" ? ["register-histories@1"] : core
      return await visit({ capabilities, call })
    } finally {
      active--
    }
  }
  return { session, processes, events }
}

test("mixed routes isolate all three live replicas and both reloads in either direction", async () => {
  for (const [writer, reader] of [["candidate", "rust"], ["rust", "candidate"]]) {
    const { session, processes, events } = simulate()
    const report = await historyRoute(peers, schedule, "mixed", writer, reader, session)
    assert.equal(report.status, "passed", `${report.stage} ${report.error}`)
    assert.deepEqual(processes.map(p => [p.id, p.role]).sort(), [
      [0, writer], [1, reader], [2, writer], ["resume", reader], ["return", writer],
    ])
    assert.deepEqual(report.saves, { joined, continued })
    assert.equal(events.length, steps.length + 1)
    for (const { before, reads } of events) {
      assert.ok(reads.includes("inspect"))
      assert.ok(reads.some(r => r.length === 0))
      assert.ok(reads.some(r => isDeepStrictEqual(r, before.observation.heads)))
    }
    // In addition to every transition, recheck every converged replica and both imports.
    for (const { id, extra } of processes) {
      const count = id === steps.at(-1).at ? 2 : 1
      assert.ok(extra.filter(r => r === "inspect").length >= count)
      assert.ok(extra.filter(r => r.length === 0).length >= count)
    }
  }
})

for (const [name, fault] of [
  ["missing equal-valued candidate IDs", ({ op, reply }) =>
    op === "inspect" && Object.keys(reply.conflicts).length ? { ...reply, conflicts: {} } : undefined],
  ["wrong dependencies with correct visible state", ({ op, reply }) => {
    if (op !== "inspect") return
    const [head] = reply.heads
    if (reply.graph[head]?.length) return { ...reply, graph: { ...reply.graph, [head]: [] } }
  }],
  ["invented change on redundant edit", ({ since, event }) => since?.length && !event.delta.length ? event.before.batch : undefined],
  ["reversed dependencies in transfer delta", ({ since, reply }) => since?.length && reply.length > 2 ? reply.toReversed() : undefined],
  ["missing change in full export", ({ since, reply }) => since?.length === 0 && reply.length > 1 ? reply.slice(1) : undefined],
  ["stale document", ({ op, id }) => op === "save" && id === "resume" ? joined : undefined],
  ["missing continuation delta", ({ since, id }) => since?.length && id === "resume" ? [] : undefined],
  ["stale final import", ({ op, id }) => op === "inspect" && id === "return" ? final.observation : undefined],
]) test(`reject ${name}`, async () => {
  const { session } = simulate(fault)
  const report = await historyRoute(peers, schedule, "mixed", "candidate", "rust", session)
  assert.equal(report.status, "failed", `${report.stage} ${report.error}`)
})

test("an unclean peer exit invalidates successful live checks", async () => {
  const { session } = simulate()
  async function lateFailure(role, visit) {
    await session(role, visit)
    throw Object.assign(Error("adapter exited unsuccessfully"), { status: "failed" })
  }
  const report = await historyRoute(peers, schedule, "mixed", "candidate", "rust", lateFailure)
  assert.equal(report.status, "failed")
})

test("a session startup error is not an adapter difference", async () => {
  const unavailable = async () => { throw Error("cannot start adapter") }
  const report = await historyRoute(peers, schedule, "mixed", "candidate", "rust", unavailable)
  assert.equal(report.status, "infrastructure-error")
})
