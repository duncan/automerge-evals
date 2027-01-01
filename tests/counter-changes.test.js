import assert from "node:assert/strict"
import test from "node:test"
import { counterChanges, counterRoute, counterVectors } from "../runner/counter-changes.js"
import { counterCut, counterEdit } from "../runner/counter-model.js"

const vectors = counterVectors(42)
const find = id => vectors.find(v => v.id === id)
const core = ["core@1", "counter@1", "changes@1", "conflicts@1"]
const narrow = ["root-counters@1"]
const bytes = tx => tx.bytes
const id = tx => `${tx.start}@${tx.actor}`

// Each process can import only the base, changes already exported by a live
// edit and, in a receiver route, the generated edits. Nothing else is shared.
function harness(v, { generated = [], inject = () => {}, offers = {} }) {
  const inbox = new Map([...v.base, ...generated].map(tx => [tx.bytes, tx]))
  const processes = [], log = []
  async function session(role, visit) {
    const process = { role, reads: [], deliveries: 0 }
    processes.push(process)
    let history = [], before
    const capabilities = offers[role] ?? (role === "candidate" ? narrow : core)
    await visit({ capabilities, call: async request => {
      const { op, actor, data, since } = request
      let reply = null
      if (op === "create") {
        assert.equal(process.actor, undefined)
        process.actor = actor
      } else if (op === "apply") {
        process.deliveries++
        log.push([role, process.actor, "apply", data])
        for (const change of data) {
          assert.ok(inbox.has(change), "delivered a change that nobody exported")
          assert.ok(!history.includes(inbox.get(change)), "delivered a change twice")
          history = [...history, inbox.get(change)]
        }
      } else if (op === "edit") {
        assert.equal(request.do.length, 1)
        const [edit] = request.do
        log.push([role, process.actor, "edit", edit])
        // Pinned JavaScript refuses to increment a counter under a plain winner
        // and reads the wrong winner after incrementing unequal counters. Such
        // edits must be the candidate's own or generated.
        if (role !== "candidate" && edit[0] === "inc") {
          const live = values(counterCut(history).observation, edit[1][0])
          assert.equal(typeof live.at(-1), "number", "asked a reference to increment a plain winner")
          assert.equal(new Set(live.filter(x => typeof x === "number")).size, 1, "asked a reference to increment unequal counters")
        }
        before = history
        history = counterEdit(before, process.actor, edit)
      } else if (op === "inspect") {
        reply = counterCut(history).observation
        process.reads.push(reply)
      } else if (op === "changes") {
        if (since.length) {
          assert.deepEqual(since, counterCut(before).observation.heads)
          const delta = history.slice(before.length)
          for (const tx of delta) {
            assert.ok(!inbox.has(tx.bytes), "authored a base or generated change")
            inbox.set(tx.bytes, tx)
          }
          reply = delta.map(bytes)
          before = undefined
        } else reply = counterCut(history).batch
      } else assert.equal(op, "reset")
      return inject({ ...process, op, since, reply, history }) ?? reply
    } })
  }
  return { session, processes, log, inbox }
}

// A receiver route may import its generated edit only if that is exactly what a
// live author exported at the same point of the candidate's own route.
async function run(v, writer, options = {}) {
  let authored
  if (writer === "rust") {
    authored = await run(v, "candidate")
    assert.equal(authored.result.status, "passed", authored.result.error)
    options = { ...options, generated: [...authored.result.next, ...(v.generateFresh ? authored.result.fresh : [])].map(change => authored.inbox.get(change)) }
  }
  const h = harness(v, options), reader = writer === "rust" ? "candidate" : "rust"
  const peers = { candidate: "candidate", rust: "rust", profile: "counters" }
  const result = await counterRoute(peers, v, "fork", writer, reader, h.session)
  return { ...h, result, next: authored?.result.next ?? result.next, fresh: authored?.result.fresh ?? result.fresh }
}

const passed = ({ result }) => assert.equal(result.status, "passed", `${result.id} ${result.stage}: ${result.error}`)

test("live authors, a generated edit for receivers, crossed deliveries and a fresh author", async () => {
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const v of vectors) for (const [a, b] of [["candidate", "rust"], ["rust", "candidate"]]) {
    const route = await run(v, a)
    passed(route)
    const { result: r, next, fresh, processes, log } = route
    const own = a === "candidate", base = v.base.map(bytes)
    assert.equal(Object.hasOwn(r, "next"), own, "only the candidate authors next")
    const edits = (role, actor, list) => list.map(edit => [role, actor, "edit", edit])
    const apply = (role, actor, ...batches) => batches.filter(x => x.length).map(x => [role, actor, "apply", x])
    assert.deepEqual(log, [
      ...apply(a, "bb", base),
      ...edits(a, "bb", v.left),
      ...apply(b, v.rightActor, base),
      ...edits(b, v.rightActor, v.right),
      ...apply(a, "bb", ...r.right.map(x => [x])),
      ...own ? edits(a, "bb", [v.next]) : apply(a, "bb", next),
      // Late is concurrent with next: its author has seen neither left nor next.
      ...edits(b, v.rightActor, [v.late]),
      ...apply(b, v.rightActor, [...r.left, ...next]),
      ...apply(a, "bb", r.late),
      ...edits(b, v.rightActor, [v.last]),
      ...apply(a, "bb", r.last),
      ...apply(a, "bc", [...base, ...r.right, ...r.late, ...r.left, ...next, ...r.last]),
      ...own || !v.generateFresh ? edits(a, "bc", [v.fresh]) : apply(a, "bc", fresh),
      ...apply(a, "bb", fresh),
      ...apply(b, v.rightActor, fresh),
    ], v.id)
    assert.deepEqual(processes.map(p => p.actor), ["bb", v.rightActor, "bc"])
    for (const p of processes) assert.deepEqual(p.reads.at(-1), processes[2].reads.at(-1))
  }
})

// Live values of a key in operation order, winner last. A number is a counter.
function values({ state, conflicts }, key) {
  const all = Object.values(conflicts["/" + key.replaceAll("~", "~0").replaceAll("/", "~1")] ?? {})
  if (!all.length && Object.hasOwn(state, key)) all.push(state[key])
  assert.deepEqual(state[key], all.at(-1))
  return all.map(x => "counter" in x ? Number(x.counter) : "int" in x ? x : Object.values(x)[0])
}

// What bb reads after left, right, next, late, last and the return.
function milestones(v, { processes }, key) {
  let at = v.left.length
  const steps = [at, at += v.right.length, ++at, ++at, ++at, ++at]
  assert.equal(processes[0].reads.length, at + 1)
  return steps.map(i => values(processes[0].reads[i], key))
}

// Worked by hand from the edits, without the model.
for (const [name, expected] of [
  ["sum-reset", [[71], [6], [6], [-58], [7], [70]]],
  ["shared-three", [[1, 1], [11, 11], [7, 7], [27, 27], [27], [29]]],
  ["partial-counters", [[1], [1, 10], [6, 15], [6, 17], [6], []]],
  ["null-over-counter", [[4], [4, null], [6], [6, false], [6, false], [-1]]],
  ["overwritten", [[0], [0], [], [], [1], [2]]],
  ["revealed", [[65], [65], [60], [60, null], [null], [0]]],
  ["vanishing", [[0, null], [0, null], [0], [], [3], [3]]],
  ["mixed-zero", [[3], [{ int: "3" }, 3], [3], [3, { int: "4" }], [3], [4]]],
  ["typed", [[3], [3], [{ int: "3" }], [{ int: "3" }], [3], [0]]],
  ["delete-both", [[1], [2, 1], [], [], [4], [5]]],
  ["wide", [[-4294967296], [-4294967297], [-2147483650], [-3], [2147483644], [4294967291]]],
]) test(`hand-worked totals: ${name}`, async () => {
  const v = find(name)
  for (const writer of ["candidate", "rust"]) {
    const route = await run(v, writer)
    passed(route)
    assert.deepEqual(milestones(v, route, "n"), expected)
  }
})

test("seeded totals are a plain running sum", async () => {
  for (let seed = 0; seed < 20; seed++) {
    const v = counterVectors(seed).find(v => v.id === `seeded-${seed}`)
    const key = v.base[0].key
    let total = Number(v.base[0].value.counter)
    const sums = [v.left, v.right, [v.next], [v.late], [v.last], [v.fresh]].map(edits => {
      for (const [action, path, by] of edits) {
        assert.deepEqual([action, path], ["inc", [key]])
        total += Number(by)
      }
      return [total]
    })
    for (const writer of ["candidate", "rust"]) {
      const route = await run(v, writer)
      passed(route)
      assert.deepEqual(milestones(v, route, key), sums)
    }
  }
})

// Read the same changes with different semantics. Heads, graph and exports stay
// right, so only the values can expose the fault.
const misread = change => p => {
  if (p.op !== "inspect") return
  const { state, conflicts } = counterCut(p.history.map(tx => ({ ...tx, ...change(tx, p) }))).observation
  return { ...p.reply, state, conflicts }
}
const mapCounters = f => p => p.op === "inspect" ? JSON.parse(JSON.stringify(p.reply), (_, x) => x?.counter ? f(x.counter) : x) : undefined
const delta = f => p => p.since?.length ? f(p) : undefined
const loseOthers = misread((tx, p) => tx.action === "inc" && tx.actor !== p.actor && { delta: "0" })
const keepPlain = misread((tx, p) => tx.action === "inc" && {
  pred: tx.pred.filter(x => p.history.some(target => id(target) === x && target.value?.counter)),
})

for (const [name, fault, writer, stage, inject] of [
  ["sum-reset", "lost concurrent increment", "candidate", "joined:0:inspect", loseOthers],
  ["sum-reset", "lost concurrent increment", "rust", "joined:inspect", loseOthers],
  ["sum-reset", "repeat put compared with the first assignment", "candidate", "next:0:delta", delta(p => p.reply.length ? undefined : ["00"])],
  ["seeded-42", "increments counted twice by a fresh import", "candidate", "fresh:base:inspect", misread((tx, p) => p.actor === "bc" && tx.action === "inc" && { delta: String(2 * tx.delta) })],
  ["sum-reset", "return missing from the export", "rust", "return:changes", p => p.deliveries === 3 && p.since?.length === 0 ? p.reply.slice(0, -1) : undefined],
  ["shared-three", "increment of the winner alone", "candidate", "left:0:inspect", misread(tx => tx.action === "inc" && { pred: tx.pred.slice(-1) })],
  ["partial-counters", "winner chosen by its last increment", "candidate", "joined:0:inspect", p => {
    const older = p.op === "inspect" && p.reply.conflicts["/n"]?.["2@bb"]
    if (older) return { ...p.reply, state: { ...p.reply.state, n: older } }
  }],
  ["null-over-counter", "plain winner left by an increment", "candidate", "next:0:inspect", keepPlain],
  ["null-over-counter", "fresh increment without a change", "candidate", "fresh:fresh:0:delta", delta(p => p.actor === "bc" ? [] : undefined)],
  ["overwritten", "late increment taken for an assignment", "candidate", "joined:0:inspect", misread((tx, p) => tx.action === "inc" && tx.actor !== p.actor && { action: "put", value: { counter: tx.delta } })],
  ["overwritten", "increment that kept an overwritten counter", "rust", "joined:inspect", misread((tx, p) => tx.action === "put" && tx.actor !== p.actor && { pred: [] })],
  ["revealed", "delete of a hidden counter", "candidate", "joined:1:inspect", p => {
    if (p.op === "inspect" && p.history.at(-1).action === "del") return { ...p.reply, state: { base: p.reply.state.base } }
  }],
  ["vanishing", "plain value left by a received increment", "rust", "joined:inspect", keepPlain],
  ["mixed-zero", "integer merged with an equal counter", "candidate", "joined:0:inspect", p => p.op === "inspect" ? { ...p.reply, conflicts: {} } : undefined],
  ["mixed-zero", "zero increment dropped", "candidate", "next:0:delta", delta(p => p.history.at(-1).action === "inc" ? [] : undefined)],
  ["typed", "integer taken for an equal counter", "candidate", "next:0:delta", delta(p => p.actor === "bb" && p.history.at(-1).value?.int ? [] : undefined)],
  ["typed", "counter read as an integer", "rust", "base:inspect", mapCounters(n => ({ int: n }))],
  ["null-over-counter", "stale Boolean on receiving the revealing increment", "rust", "return:inspect", p => {
    if (p.op === "inspect" && p.history.at(-1).actor === "bc") return { ...p.reply, state: { ...p.reply.state, n: { bool: false } } }
  }],
  ["delete-both", "only the winner deleted", "candidate", "next:0:inspect", misread(tx => tx.action === "del" && { pred: tx.pred.slice(-1) })],
  ["delete-both", "string order of assignment counters", "candidate", "joined:0:inspect", p => {
    if (p.op === "inspect" && p.reply.conflicts["/n"]) return { ...p.reply, state: { ...p.reply.state, n: { counter: "2" } } }
  }],
  ["wide", "positive total clamped", "candidate", "fresh:fresh:0:inspect", mapCounters(n => ({ counter: String(Math.min(Number(n), 2147483647)) }))],
  ["wide", "total wrapped to 32 bits", "candidate", "left:0:inspect", mapCounters(n => ({ counter: String(n | 0) }))],
]) test(`counter route, ${writer} first, rejects ${fault}: ${name}`, async () => {
  const { result } = await run(find(name), writer, { inject: p => p.role === "candidate" ? inject(p) : undefined })
  assert.deepEqual([result.status, result.stage], ["failed", "candidate:" + stage], result.error)
})

test("a reference must agree with the generated edit before the candidate receives it", async () => {
  const { result, log } = await run(find("vanishing"), "rust", { inject: p => p.role === "rust" ? keepPlain(p) : undefined })
  assert.deepEqual([result.status, result.stage], ["failed", "rust:predicted:inspect"], result.error)
  assert.equal(log.filter(([role, , op]) => role === "candidate" && op === "apply").length, 1)
})

test("a refused increment fails and a broken peer does not", async () => {
  for (const status of ["failed", "infrastructure-error"]) {
    const { result } = await run(find("null-over-counter"), "candidate", { inject: p => {
      if (p.op === "edit" && p.role === "candidate" && p.history.at(-1).action === "inc") {
        throw Object.assign(Error("edit: request rejected"), { status })
      }
    } })
    assert.deepEqual([result.status, result.stage], [status, "candidate:next:0:edit"])
  }
})

test("each session must offer the profile that was scheduled", async () => {
  const partial = core.map(c => core.filter(x => x !== c))
  for (const candidate of [[], core, ...partial]) {
    const { result } = await run(find("sum-reset"), "candidate", { offers: { candidate } })
    assert.deepEqual([result.status, result.stage], ["failed", "candidate:hello"])
  }
  for (const rust of [narrow, ...partial]) {
    const { result } = await run(find("sum-reset"), "candidate", { offers: { rust } })
    assert.deepEqual([result.status, result.stage], ["failed", "rust:hello"])
  }
  passed(await run(find("sum-reset"), "candidate", { offers: { candidate: [...partial[0], ...narrow] } }))
})

test("neither partial core nor another root profile promises counter exchange", async () => {
  const others = ["register-root-bool@1", "nested-maps@1", "register-histories@1", "root-list-null-bool@1"]
  for (const capabilities of [others, ...core.map(c => core.filter(x => x !== c))]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const report = await counterChanges("control", { command, version: "1" }, 42)
    assert.equal(report.status, "unsupported", report.error)
    assert.deepEqual(report.results, [])
    assert.ok(!Object.hasOwn(report, "passed"))
  }
})
