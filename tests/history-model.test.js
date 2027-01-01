import assert from "node:assert/strict"
import test from "node:test"
import { modelHistory } from "../runner/history-model.js"

const actors = ["aa", "bb", "bb00"]
const f = { bool: false }, t = { bool: true }, n = { null: null }
const put = (at, value, key = "x") => ({ at, edit: ["put", [key], value] })
const del = at => ({ at, edit: ["del", ["x"]] })
const take = (at, from) => ({ at, from })
const broadcast = [take(1, 0), take(2, 0)]

test("resume-winner: exact history with independent delivery orders and actor resumption", () => {
  const schedule = { actors: ["02", "0100", "aa"], steps: [
    put(2, n), take(0, 2), take(1, 2), put(1, t), put(0, f),
    take(0, 1), take(1, 0), take(2, 1), take(2, 0),
  ] }
  const { steps, final } = modelHistory(schedule, put(0, n))
  const [base, left, right, end] = final.transactions
  const tips = [left.hash, right.hash].sort()
  const joined = modelHistory(schedule).final
  assert.deepEqual(joined.observation, {
    state: { x: f }, objects: {}, conflicts: { "/x": { "2@0100": t, "2@02": f } }, heads: tips,
    graph: { [base.hash]: [], [left.hash]: [base.hash], [right.hash]: [base.hash] },
    actors: { [base.hash]: "aa", [left.hash]: "0100", [right.hash]: "02" },
  })
  for (const i of [5, 6, 7, 8]) assert.deepEqual(steps[i].after, joined)
  assert.deepEqual(steps[7].delta, final.batch.slice(1, 3))
  assert.deepEqual(steps[8].delta, [])
  assert.deepEqual(steps[9].before, joined)
  assert.deepEqual(steps[9].delta, [final.batch[3]])
  // Same bytes as the existing resume-winner register checkpoint.
  assert.deepEqual(end, {
    actor: "02", seq: 2, start: 3, key: "x", action: "put", value: n, pred: ["2@0100", "2@02"], deps: tips,
    hash: "10816c1baa8efa5a97f546e61fa63c461f880a8770b0fc2ca923edb3c0991046",
  })
})

test("repeating a winner keeps one ID; choosing a loser or deleting targets all", () => {
  const prefix = [put(2, n), put(0, n), put(1, f), take(0, 2), take(0, 1)]
  for (const [edit, action, pred, state, survivors] of [
    [put(0, n), "del", ["1@aa", "1@bb"], { x: n }, ["1@bb00"]],
    [put(0, f), "put", ["1@aa", "1@bb", "1@bb00"], { x: f }, ["2@aa"]],
    [del(0), "del", ["1@aa", "1@bb", "1@bb00"], {}, []],
  ]) {
    const { steps, final } = modelHistory({ actors, steps: [...prefix, edit, ...broadcast] }, put(0, t))
    const { before, after } = steps[5]
    assert.deepEqual(before.observation.conflicts, { "/x": { "1@aa": n, "1@bb": f, "1@bb00": n } })
    const tx = after.transactions.at(-1)
    assert.equal(tx.action, action)
    assert.deepEqual(tx.pred, pred)
    assert.deepEqual(tx.deps, before.observation.heads)
    assert.deepEqual(after.observation.state, state)
    assert.deepEqual(after.observation.conflicts, {})
    assert.deepEqual(final.transactions.at(-1).pred, survivors)
  }
})

test("a delete cannot remove a concurrent put; no-op and relay preserve counters and closure", () => {
  const { steps, final } = modelHistory({ actors, steps: [
    put(0, n), take(1, 0), put(1, t), put(0, { null: null }), del(0),
    take(2, 0), take(2, 1), take(0, 2), take(1, 2),
  ] })
  const [root, replacement, removal] = final.transactions
  assert.deepEqual(steps[3].delta, [])
  assert.deepEqual(steps[3].before, steps[3].after)
  assert.deepEqual([removal.seq, removal.start, removal.pred], [2, 2, ["1@aa"]])
  assert.deepEqual(steps[5].delta, [final.batch[0], final.batch[2]])
  assert.deepEqual(steps[5].after.observation.state, {})
  assert.deepEqual(steps[6].delta, [final.batch[1]])
  assert.deepEqual(removal.deps, [root.hash])
  assert.deepEqual(final.observation.heads, [replacement.hash, removal.hash].sort())
  assert.deepEqual(final.observation.state, { x: t })
})

test("numeric counter beats actor and decimal ordering; exact keys and escaped pointers", () => {
  const key = "é/~", other = "e\u0301/~"
  const chain = Array.from({ length: 9 }, (_, i) => put(0, i % 2 ? f : t, other))
  const { final } = modelHistory({ actors, steps: [
    ...chain, put(0, n, key), put(2, t, "z"), put(2, f, key), take(0, 2), ...broadcast,
  ] })
  assert.deepEqual(final.observation.state, { [key]: n, [other]: t, z: t })
  assert.deepEqual(final.observation.conflicts, { "/é~1~0": { "2@bb00": f, "10@aa": n } })
})

test("require nonempty converged history before continuation, and present deletes", () => {
  for (const steps of [[], [put(0, t)], [put(0, t), put(1, t), put(2, t)]]) {
    assert.throws(() => modelHistory({ actors, steps }, put(0, n)), /converged/)
  }
  assert.throws(() => modelHistory({ actors, steps: [del(0)] }), /present/)
})

test("resuming an actor depends on the frontier, not a redundant direct edge to its last change", () => {
  const { final } = modelHistory({ actors, steps: [
    put(0, t), take(1, 0), put(1, f), take(0, 1), put(0, t), ...broadcast,
  ] })
  const [a, b, resumed] = final.transactions
  assert.deepEqual(b.deps, [a.hash])
  assert.deepEqual(resumed.deps, [b.hash])
  assert.equal(resumed.hash, "97425426198593682e6b4cabcfa7fb74938fc2bf1bb7e7f998f7a4a38ef77df3")
})

test("targeted seeds exercise three-way selection, replacement and persistence", async () => {
  const { historySchedule } = await import("../runner/history-schedule.js")
  for (const [seed, action, count] of [[5796, "del", 2], [16587, "put", 3]]) {
    const { before, after } = modelHistory(historySchedule(seed)).steps[23]
    const tx = after.transactions.at(-1)
    const pointer = "/" + tx.key.replaceAll("~", "~0").replaceAll("/", "~1")
    assert.equal(Object.keys(before.observation.conflicts[pointer]).length, 3)
    assert.equal(tx.action, action)
    assert.equal(tx.pred.length, count)
  }
  assert.equal(Object.keys(modelHistory(historySchedule(142)).final.observation.conflicts["/flag"]).length, 3)
})
