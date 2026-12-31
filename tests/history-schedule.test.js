import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { historySchedule } from "../runner/history-schedule.js"
import { change, del, project, visible } from "../runner/register-vectors.js"

test("history seeds are bounded and replay independently", () => {
  for (const seed of [-1, 0x80000000, 1.5, "42", undefined]) assert.throws(() => historySchedule(seed), RangeError)
  const schedule = historySchedule(42)
  assert.equal(schedule.seed, 42)
  const saved = JSON.stringify(schedule)
  assert.equal(createHash("sha256").update(saved).digest("hex"),
    "ceea4c89d617e8ae30d7bff622c700d5e6c66e1224e5cfa900e04d6995695fc2")
  schedule.actors.reverse()
  schedule.steps[0].edit[1][0] = "changed"
  historySchedule(7)
  assert.equal(JSON.stringify(historySchedule(42)), saved)
})

// Replay against the existing register primitives, counting effective changes
// rather than edit requests when checking deliveries and final convergence.
test("generated histories exercise selection, resumption and productive joins", () => {
  const actions = new Set(), routes = new Set(), keys = new Set()
  for (const seed of [...Array(64).keys(), 0x7fffffff]) {
    const { actors, steps } = historySchedule(seed)
    assert.deepEqual(actors, ["bb", "bb00", "bc"])
    assert.ok(steps.length <= 32)
    const edits = steps.filter(step => step.edit)
    assert.ok(edits.length >= 12 && edits.length <= 18)
    actions.add(edits.map(step => step.edit[0]).join())
    routes.add(steps.filter(step => !step.edit).map(({ at, from }) => `${from}>${at}`).join())
    keys.add(edits[0].edit[1][0])
    const histories = actors.map(() => new Set())
    const seen = new Set()
    for (const { at, edit, from } of steps) {
      const local = histories[at]
      if (!edit) {
        const size = local.size
        for (const op of histories[from]) local.add(op)
        assert.ok(local.size > size)
        continue
      }
      const [action, path, tag] = edit
      assert.equal(path.length, 1)
      const [key] = path
      assert.ok(key && Buffer.byteLength(key) <= 8 && !(key in Object.prototype))
      const history = [...local]
      const candidates = visible(history, key)
      const winner = candidates.at(-1)
      let op
      if (action === "del") {
        assert.ok(winner)
        seen.add("delete")
        op = change(history, actors[at], [key, del])
      } else {
        assert.equal(action, "put")
        const value = tag.bool ?? null
        assert.deepEqual(tag, value === null ? { null: null } : { bool: Boolean(value) })
        if (winner?.value === value) {
          if (candidates.length === 1) {
            seen.add("repeat")
            continue
          }
          seen.add(candidates.every(c => c.value === value) ? "equal" : "distinct")
          op = change(history, actors[at], [key, del], undefined, candidates.slice(0, -1))
        } else {
          if (!winner && history.some(o => o.key === key && o.value === del)) seen.add("reinsert")
          op = change(history, actors[at], [key, value])
        }
      }
      const previous = history.findLast(o => o.actor === op.actor)
      if (previous && previous.counter + 1 < op.counter) seen.add("gap")
      local.add(op)
    }
    assert.deepEqual(seen, new Set(["repeat", "equal", "distinct", "delete", "reinsert", "gap"]))
    for (const history of histories) assert.deepEqual(history, histories[0])
    const final = [...histories[0]]
    for (const key of ["é", "e\u0301"]) assert.ok(final.some(op => op.key === key))
    assert.ok(Object.keys(project(final).observation.state).length)
  }
  for (const variants of [actions, routes, keys]) assert.ok(variants.size >= 4)
})
