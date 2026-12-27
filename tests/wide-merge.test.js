import { test } from "node:test"
import assert from "node:assert/strict"
import { Adapter } from "../runner/adapter.js"
import { evaluate } from "../runner/evaluate.js"
import { read, root, validateScenario } from "../runner/schema.js"

test("wide-merge detects a duplicate in place of the last change of each nonempty suffix", async () => {
  const scenario = validateScenario(read(root + "scenarios/history/wide-merge.json"))
  const js = new Adapter(read(root + "versions.json").adapters.javascript)
  const send = js.send.bind(js)
  const run = () => evaluate(scenario, ["javascript"], new Map([["javascript", js]]))
  try {
    assert.equal((await run()).status, "passed")
    // Each export has a distinct length. Corrupt just one, preserving its count.
    for (const [checkpoint, count] of [["wide", 16], ["at_4", 12], ["at_8", 8], ["at_12", 4]]) {
      js.send = async (request) => {
        const reply = await send(request)
        if (request.op === "changes" && reply.length === count) reply[count - 1] = reply[count - 2]
        return reply
      }
      const result = await run()
      assert.equal(result.status, "failed", checkpoint)
      assert.equal(result.operation.same, "at_16")
      assert.equal(result.path, `replayed_${checkpoint}/state/n/int`)
      assert.equal(result.expected, "16")
      assert.equal(result.actual, "15")
    }
  } finally {
    js.stop()
  }
})
