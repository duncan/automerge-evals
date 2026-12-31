import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { Adapter } from "../runner/adapter.js"
import { evaluate } from "../runner/evaluate.js"
import { evaluateFixture, evaluateFixtureWithOracle, readFixture } from "../runner/fixtures.js"
import { changeBody, changeHash, chunk } from "../runner/format.js"
import { read, root, validateScenario } from "../runner/schema.js"

const scenario = validateScenario(read(root + "scenarios/binary-ladder/atomic-02-null-bool.json"))
const deps = readFixture(scenario.id).observation.heads
const { adapters, builds } = read(root + "versions.json")
let candidate, oracle
before(() => {
  candidate = new Adapter(adapters.javascript)
  oracle = new Adapter(builds["javascript-3.5.0"])
  oracle.name = "javascript-3.5.0"
})
after(() => {
  candidate.stop()
  oracle.stop()
})

// Replace just one post-import edit with a real change. The adapter itself supplies
// every observation, save and export, including the oracle's fresh-authoring run.
async function run(external, doc, body) {
  let head
  const reader = {
    version: candidate.version,
    hello: () => candidate.hello(),
    async send(request) {
      if (request.op !== "edit" || request.doc !== doc) return candidate.send(request)
      assert.deepEqual(request.do, [["put", ["__post_import"], { bool: true }]])
      if (body) await candidate.send({ op: "apply", doc, data: [chunk(1, body).toString("hex")] })
      else await candidate.send(request)
      head = (await candidate.send({ op: "inspect", doc })).heads[0]
      return null
    },
  }
  const work = external ? evaluateFixtureWithOracle(oracle) : evaluateFixture
  const result = await evaluate(scenario, ["javascript"], new Map([["javascript", reader]]), work)
  return { result, head }
}

for (const [doc, actor, other] of [["document", "eeee", "eeef"], ["changes", "eeef", "eeee"]]) {
  // The fixture's only change wrote three scalars. The first new op must be 4.
  const expected = { actor, start: 4, time: 0 }
  const encode = (fields) => changeBody([{ key: "__post_import", meta: 2 }], { deps, ...expected, ...fields })
  for (const external of [false, true]) {
    const label = `${doc} post-import ${external ? "with" : "without"} oracle`
    test(`${label}: real edit and equivalent applied change pass`, async () => {
      const control = encode({})
      for (const body of [undefined, control]) {
        const { result, head } = await run(external, doc, body)
        assert.equal(result.status, "passed", result.error ?? result.status)
        assert.equal(head, changeHash(control))
      }
    })
    for (const [field, value] of [["actor", "dddd"], ["actor", other], ["start", 9], ["time", 7]]) {
      test(`${label}: reject ${field}=${value} even when bytes and observations agree`, async () => {
        const body = encode({ [field]: value })
        const { result, head } = await run(external, doc, body)
        assert.equal(head, changeHash(body))
        assert.equal(result.status, "failed")
        assert.equal(result.path, `${doc}/post-edit/change/${field}`)
        assert.equal(result.expected, String(expected[field]))
        assert.equal(result.actual, String(value))
      })
    }
  }
}
