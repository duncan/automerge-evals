import assert from "node:assert/strict"
import { test } from "node:test"
import { Adapter } from "../runner/adapter.js"
import { evaluate } from "../runner/evaluate.js"
import { evaluateFixture, readFixture } from "../runner/fixtures.js"
import { changeBody, chunk } from "../runner/format.js"
import { read, root, validateScenario } from "../runner/schema.js"

const scenario = validateScenario(read(root + "scenarios/binary-ladder/atomic-02-null-bool.json"))
const deps = readFixture(scenario.id).observation.heads
const good = { deps, start: 4 }
const row = { key: "__post_import", meta: 2 }

// The candidate edits and observes correctly, but exports different bytes for its new change and
// reads those bytes back as the change it meant. Only the witness can notice without an oracle.
for (const [doc, actor] of [["document", "eeee"], ["changes", "eeef"]])
  for (const [path, fields, options] of [
    ["ops/0/key", { key: "wrong" }], ["ops/0/value/bool", { meta: 1 }],
    ["seq", {}, { seq: 2 }], ["deps/length", {}, { deps: [] }],
    ["message", {}, { message: "x" }], ["suffix", {}, { trailing: Buffer.of(1) }],
  ])
    test(`${doc}: reject an export with a different ${path}`, async () => {
      const js = new Adapter(read(root + "versions.json").adapters.javascript)
      const fake = chunk(1, changeBody([{ ...row, ...fields }], { ...good, actor, ...options })).toString("hex")
      let real
      const reader = {
        version: js.version, hello: () => js.hello(),
        async send(request) {
          if (request.op === "apply") request = { ...request, data: request.data.map((b) => (b === fake ? real : b)) }
          const reply = await js.send(request)
          if (request.op !== "changes" || request.doc !== doc) return reply
          real = reply.at(-1)
          return [...reply.slice(0, -1), fake]
        },
      }
      try {
        const result = await evaluate(scenario, ["c"], new Map([["c", reader]]), evaluateFixture)
        assert.equal(result.status, "failed")
        assert.equal(result.path, `${doc}/post-edit/change/${path}`)
      } finally { js.stop() }
    })
for (const lie of ["hash", "actor"])
  test(`reject a misreported ${lie} for the new change`, async () => {
    const js = new Adapter(read(root + "versions.json").adapters.javascript)
    const fake = "f".repeat(64)
    const reader = {
      version: js.version, hello: () => js.hello(),
      async send(request) {
        const reply = await js.send(request)
        if (request.op !== "inspect" || Object.keys(reply.graph).length < 2) return reply
        const [head] = reply.heads
        if (lie === "actor") return { ...reply, actors: { ...reply.actors, [head]: "dddd" } }
        return JSON.parse(JSON.stringify(reply).replaceAll(head, fake))
      },
    }
    try {
      const result = await evaluate(scenario, ["c"], new Map([["c", reader]]), evaluateFixture)
      assert.equal(result.status, "failed")
      assert.match(result.path, lie === "hash" ? /^document\/post-edit\/change\/hash$/ : /^document\/post-edit\/actors\//)
    } finally { js.stop() }
  })
