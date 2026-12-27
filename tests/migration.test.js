import { test } from "node:test"
import assert from "node:assert/strict"
import { Adapter } from "../runner/adapter.js"
import { checkHistory, evaluate } from "../runner/evaluate.js"
import { ballot, checkBallotHistory, route } from "../runner/migration.js"
import { validateScenario } from "../runner/schema.js"

test("migration requires three distinct pins and cannot run as an ordinary pair", () => {
  assert.throws(() => route(["rust", "javascript", "rust"]), /three distinct/)
  assert.throws(() => route(["rust", "javascript", "other"]), /unknown build/)
  const s = ballot()
  const noReader = structuredClone(s)
  delete noReader.steps.find((x) => x.side === "reader").side
  assert.throws(() => validateScenario(noReader, { migration: true }), /writer, relay and reader/)
  assert.throws(() => validateScenario(s), /npm run migration/)
  assert.throws(() => validateScenario({ ...s, category: "interop" }), /relay role/)
  s.steps.find((x) => x.op === "merge").from = "middle"
  assert.throws(() => validateScenario(s, { migration: true }), /invalid local/)
})

test("all three roles must support the journey", async () => {
  const names = ["first", "second", "third"]
  const s = ballot()
  const pool = new Map(names.map((name) => [name, {
    hello: async () => ({ capabilities: name === "second" ? ["core@1"] : s.requires }),
    send: async () => {},
  }]))
  assert.equal((await evaluate(s, names, pool)).status, "unsupported")
})

// Exercise routing without requiring native builds in the unit test. CI runs
// the actual mixed-version journey separately, after building both Rust pins.
test("each import goes to its own process and later writes cannot rewrite history", async () => {
  const names = ["first", "second", "third"]
  const [, js, old] = route(["rust", "javascript", "javascript-3.5.0"])
  const pool = new Map(names.map((name, i) => [name, new Adapter(i === 1 ? old : js)]))
  try {
    const writes = []
    for (const [name, adapter] of pool) {
      const send = adapter.send.bind(adapter)
      adapter.send = (req) => {
        if (req.op === "edit") writes.push([name, req.doc])
        return send(req)
      }
    }
    const result = await evaluate(ballot(), names, pool)
    assert.equal(result.status, "passed", JSON.stringify(result))
    assert.deepEqual(writes, [
      ["first", "original"], ["first", "offline"], ["second", "middle"],
      ["third", "latest"], ["first", "offline"],
    ])
    const obs = result.observations
    checkBallotHistory(obs)
    // A redundant edge preserves reachability and tips but changes the exact deps.
    const wrongParent = structuredClone(obs)
    wrongParent.counted.graph[obs.counted.heads[0]] = [...obs.revised.heads, ...obs.base.heads].sort()
    checkHistory(wrongParent.counted)
    assert.throws(() => checkBallotHistory(wrongParent), /counted\/graph/)
    const rewritten = structuredClone(obs)
    const replacement = "0".repeat(64)
    rewritten.merged.heads = [replacement, ...obs.counted.heads].sort()
    for (const field of ["graph", "actors"]) {
      const entries = rewritten.merged[field]
      entries[replacement] = entries[obs.local.heads[0]]
      delete entries[obs.local.heads[0]]
    }
    checkHistory(rewritten.merged)
    assert.throws(() => checkBallotHistory(rewritten), /merged\/heads/)
    const lostBranch = structuredClone(obs)
    lostBranch.closed.graph[obs.closed.heads[0]] = obs.counted.heads
    assert.throws(() => checkBallotHistory(lostBranch), /closed\/graph/)
  } finally {
    for (const adapter of pool.values()) adapter.stop()
  }
})
