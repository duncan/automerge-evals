// Representative review faults, not the original scripts. See docs/mutations.md.
import assert from "node:assert/strict"
import { test } from "node:test"
import { isDeepStrictEqual } from "node:util"
import { generate } from "../generators/random.js"
import { Adapter } from "../runner/adapter.js"
import { Difference, evaluate, extractConflictValues } from "../runner/evaluate.js"
import { ballot, checkBallotHistory } from "../runner/migration.js"
import { read, root, validate, validateScenario } from "../runner/schema.js"

// One real process per role. evaluate resets them before each run. For values
// schedules expose only sets of distinct candidates, never operation IDs.
function suite(scenario, cases) {
  test(scenario.id, async (t) => {
    const migration = scenario.category === "migration"
    const sets = scenario.requires.includes("conflict-values@1")
    const names = migration ? ["writer", "relay", "reader"] : ["writer", "reader"]
    const { javascript } = read(root + "versions.json").adapters
    const processes = names.map(() => new Adapter(javascript))
    t.after(() => processes.forEach((adapter) => adapter.stop()))

    function run(inject = (req, send) => send(req)) {
      const pool = new Map()
      for (const [i, name] of names.entries()) {
        const adapter = processes[i]
        async function send(req) {
          const reply = await adapter.send(req)
          if (sets && req.op === "inspect") {
            reply.conflictValues = extractConflictValues(reply)
            reply.conflicts = {}
          }
          return reply
        }
        pool.set(name, {
          version: adapter.version,
          async hello() {
            const info = await adapter.hello()
            return sets ? { ...info, capabilities: info.capabilities.filter((c) => c !== "conflicts@1") } : info
          },
          async send(req) {
            const reply = await inject(req, send)
            if (req.op === "inspect") validate("observation", reply)
            return reply
          },
        })
      }
      return evaluate(scenario, names, pool)
    }

    const control = await run()
    assert.equal(control.status, "passed", control.error || control.reason)
    if (migration) checkBallotHistory(control.observations)

    async function detects(label, inject, path, expected, actual) {
      await t.test(label, async () => {
        const result = await run(inject)
        assert.equal(result.status, "failed", result.error || result.reason)
        assert.equal(result.path, path, result.error)
        assert.deepEqual(result.expected, typeof expected === "function" ? expected(result.observations) : expected)
        assert.deepEqual(result.actual, actual)
      })
    }
    await cases({ detects, obs: control.observations, run, t })
  })
}

function inspect(doc, mutate) {
  return async (req, send) => {
    const reply = await send(req)
    if (req.op === "inspect" && req.doc === doc) await mutate(reply, req, send)
    return reply
  }
}

function scenario(path) {
  return validateScenario(read(root + "scenarios/" + path + ".json"))
}

// Change only the reported patches. The real document still supplies the
// expected state; replay of the altered stream supplies the actual state.
function patches(op, mutate) {
  return async (req, send) => {
    const reply = await send(req)
    if (req.op === op && req.patches) {
      mutate(reply.patches)
      validate("patches", reply)
    }
    return reply
  }
}

// Hide an entire tip so generic graph consistency still passes. The schedule
// must predict the number of heads independently of the visible values.
const hiddenHead = inspect("a", ({ heads, graph, actors }) => {
  const hash = heads.pop()
  delete graph[hash]
  delete actors[hash]
})

suite(validateScenario(generate(42, { profile: "values" })), async ({ detects }) => {
  await detects("#54 drop a losing title", inspect("a", ({ conflictValues }) => {
    conflictValues["/title"] = conflictValues["/title"].filter((v) => v.str !== "v1")
  }), "merged/conflictValues/~1title/1/str", "v1", "v3")
  await detects("#54 choose a losing title", inspect("a", ({ state, conflictValues }) => {
    state.title = conflictValues["/title"].find((v) => v.str === "v1")
  }), "mergedWinner/state/title/str", "v3", "v1")
  await detects("#54 hide a tip", hiddenHead, "merged/headCount", 3, 2)
})

const equal = validateScenario(generate(44, { profile: "values" }))
suite(equal, async ({ detects }) => {
  // Check the trigger from the actual writes, not from an empty conflict set.
  const branches = equal.steps.slice(0, equal.steps.findIndex((s) => s.op === "merge"))
  const writes = branches.filter((s) => s.op === "edit").slice(1)
  assert.equal(new Set(writes.map((s) => s.doc)).size, 3)
  for (const step of writes) assert.deepEqual(step.do.find(([, [k]]) => k === "status")[2], { str: "v1" })
  await detects("#55 lose unanimous status", inspect("a", ({ state }) => {
    delete state.status
  }), "mergedWinner/state/status", { status: { str: "v1" } }, {})
  await detects("#55 hide a unanimous writer", hiddenHead, "merged/headCount", 3, 2)
  const invented = [{ str: "base" }, { str: "v1" }]
  await detects("#55 invent a status conflict", inspect("a", ({ conflictValues }) => {
    conflictValues["/status"] = structuredClone(invented)
  }), "merged/conflictValues/~1status", {}, { "/status": invented })
})

suite(scenario("interop/unicode-map-keys"), async ({ detects }) => {
  const nfd = "e\u0301"
  // Resolve collisions in favor of the NFC entry regardless of key order.
  const normalize = (obj) => Object.fromEntries(Object.keys(obj).map((k) => [k.normalize(), obj[k.normalize()] ?? obj[k]]))
  await detects("#57 normalize imported object pointers", inspect("b", (obs) => {
    obs.objects = normalize(obs.objects)
  }), "loaded/objects/~1~00~01~1" + nfd, { ["/~0~1/" + nfd]: "4@aa" }, {})
  await detects("#57 normalize imported keys", inspect("b", ({ state }) => {
    state["~/"].map = normalize(state["~/"].map)
  }), "loaded/state/~0~1/map/" + nfd, { [nfd]: { map: { n: { int: "2" } } } }, {})
  await detects("#57 delete both spellings", (req, send) => {
    if (req.op === "edit" && req.do[0][0] === "del")
      return send({ ...req, do: [...req.do, ["del", ["~/", nfd]]] })
    return send(req)
  }, "remaining/state/~0~1/map/" + nfd, { [nfd]: { map: { n: { int: "7" } } } }, {})
})

suite(validateScenario(generate(44, { profile: "pastvalues" })), async ({ detects, obs }) => {
  await detects("#58 lose past conflicts only after final reload", inspect("c", (past, req) => {
    if (req.at) past.conflictValues = {}
  }), "c-at-merged/conflictValues/~1title", obs.merged.conflictValues, {})
  await detects("#58 leak current conflicts into a clear past", inspect("a", async (past, req, send) => {
    if (req.at && !Object.keys(past.conflictValues).length)
      past.conflictValues = (await send({ op: "inspect", doc: req.doc })).conflictValues
  }), "a-at-partial-b/conflictValues/~1title", {}, obs.crossed.conflictValues)
})

suite(ballot(), async ({ detects, run, t }) => {
  await detects("#59 acknowledge merge without merging", (req, send) =>
    req.op === "merge" ? null : send(req), "merged/state/votes/counter", "7", "1")
  await detects("#59 count offline vote twice", (req, send) => {
    if (req.op === "edit" && req.doc === "offline" && req.do[0][0] === "inc")
      return send({ ...req, do: [...req.do, req.do[0]] })
    return send(req)
  }, "local/state/votes/counter", "1", "2")
  const replacement = "0".repeat(64)
  await detects("#59 rewrite imported base hash", inspect("middle", ({ heads, graph, actors }) => {
    const [old] = heads
    heads[0] = replacement
    for (const field of [graph, actors]) {
      field[replacement] = field[old]
      delete field[old]
    }
  }), "opened/heads/0", (obs) => obs.base.heads[0], replacement)

  // Use a real fresh author, consistently, so even exact same-history
  // comparisons at import pass. Only the migration knows who should write.
  await t.test("#59 wrong author caught only by migration history", async () => {
    const result = await run((req, send) => send(req.op === "create" && req.doc === "latest"
      ? { ...req, actor: "ff" } : req))
    assert.equal(result.status, "passed", result.error || result.reason)
    const [hash] = result.observations.counted.heads
    assert.throws(() => checkBallotHistory(result.observations), (e) =>
      e instanceof Difference && e.path === "counted/actors/" + hash && e.expected === "dd" && e.actual === "ff")
  })
})

suite(scenario("sync/sync-saved-state-used"), async ({ detects }) => {
  await detects("#32 reconnect from scratch", (req, send) => {
    if (req.op === "connect" && req.doc === "a" && req.state)
      return send({ op: "connect", doc: req.doc, peer: req.peer })
    return send(req)
  }, "resumed/smallerThan", true, false)
})

suite(scenario("sync/sync-unknown-need"), async ({ detects }) => {
  let requested = false
  await detects("#33 suppress the reply to an unknown need", async (req, send) => {
    const reply = await send(req)
    if (req.op === "receive" && req.doc === "b" && req.data === "420001" + "11".repeat(32) + "0000")
      requested = true
    if (requested && req.op === "send" && req.doc === "b" && reply) return null
    return reply
  }, "reply/quiet", false, true)
})

suite(scenario("sync/sync-formatted-text"), async ({ detects, obs }) => {
  await detects("#32 lose bold on the receiver", inspect("b", ({ marks, spans }) => {
    assert.deepEqual(marks["/t"].map((m) => m.name), ["bold"])
    delete marks["/t"]
    const bold = spans["/t"].find((s) => s.marks?.bold)
    delete bold.marks.bold
    if (!Object.keys(bold.marks).length) delete bold.marks
  }), "b_done/marks/~1t", obs.b_done.marks, {})
  await detects("#32 lose bold only in the receiver's spans", inspect("b", ({ marks, spans }) => {
    assert.deepEqual(marks, obs.b_done.marks)
    const bold = spans["/t"][2]
    assert.deepEqual(bold, { text: "bold", marks: { bold: { bool: true } } })
    delete bold.marks
  }), "b_done/spans/~1t/1/text", "plain ", "plain bold")
})

suite(scenario("patches/patch-list-last-counter"), async ({ detects }) => {
  await detects("#33 insert before the incremented counter", patches("merge", (list) => {
    const insert = list.find(([op]) => op === "insert")
    assert.deepEqual(insert, ["insert", ["l", 1], [{ str: "next" }]])
    insert[1][1] = 0
  }), "before/patched/state/l/list/0/counter", { counter: "3" }, { str: "next" })
})

suite(scenario("patches/patch-load-into-empty"), async ({ detects }) => {
  await detects("#42 report no patches for the incremental load", patches("loadIncremental", (list) => {
    assert.ok(list.length)
    list.length = 0
  }), "empty/patched/state/l", { l: { list: [{ str: "x" }] } }, {})
})

suite(scenario("patches/patch-own-edits"), async ({ detects }) => {
  await detects("#42 omit the final deletion", patches("edit", (list) => {
    assert.deepEqual(list.pop(), ["del", ["t", 2], 1])
  }), "before/patched/state/t/text", "aXcf", "aXbcf")
})

suite(scenario("cursors/cursor-before-its-time"), async ({ detects }) => {
  let early
  await detects("#42 resolve a future cursor at current heads", async (req, send) => {
    if (req.op === "position" && early && isDeepStrictEqual(req.at, early)) {
      const { at, ...current } = req
      const index = await send(current)
      assert.equal(index, 1)
      return index
    }
    const reply = await send(req)
    if (req.op === "inspect" && reply.state.t.text === "ab") early = reply.heads
    return reply
  }, "a", "position rejection", "accepted")
})

suite(scenario("history/past-counter-decremented"), async ({ detects }) => {
  await detects("#42 read today's map counter in the past", inspect("a", async (past, req, send) => {
    if (req.at) past.state.c = (await send({ op: "inspect", doc: req.doc })).state.c
  }), "past/state/c/counter", "7", "12")
})

suite(scenario("history/wide-merge"), async ({ detects }) => {
  let eighth
  await detects("#33 truncate the eight-change suffix", async (req, send) => {
    const reply = await send(req)
    if (req.op === "inspect" && reply.state.n?.int === "8") eighth = reply.heads
    if (req.op === "changes" && eighth && isDeepStrictEqual(req.since, eighth)) {
      assert.equal(reply.length, 8)
      reply.pop()
    }
    return reply
  }, "since_at_8/count", 8, 7)
})
