import assert from "node:assert/strict"
import test from "node:test"
import { counterVectors } from "../runner/counter-changes.js"
import { counterDocumentRoute, counterDocuments, counterDocumentVectors } from "../runner/counter-documents.js"
import { counterCut, counterEdit } from "../runner/counter-model.js"
import { chunk, documentBody, inspectFile, sleb } from "../runner/format.js"

const vectors = counterDocumentVectors(42)
const find = id => vectors.find(v => v.id === id)
const core = ["core@1", "binary@1", "counter@1", "changes@1", "conflicts@1"]
const narrow = ["root-counters@1", "root-counter-documents@1"]
const files = ["prefix", "joined", "next", "last", "fresh"]
const bytes = tx => tx.bytes
const id = tx => `${tx.start}@${tx.actor}`
const branch = (v, actor, edits) => edits.reduce((h, e) => counterEdit(h, actor, e), v.base)

// Assignments and increments have rows, by key bytes and then operation ID.
// Deletes appear only as successors. A counter row keeps its first value. This
// is a synthetic carrier, not adapter evidence.
function document(history, change = rows => rows) {
  const { heads } = counterCut(history).observation
  const actors = [...new Set(history.map(t => t.actor))].sort()
  const index = h => history.findIndex(t => t.hash === h)
  const ref = t => [actors.indexOf(t.actor), t.start]
  const order = (a, b) => a.start - b.start || actors.indexOf(a.actor) - actors.indexOf(b.actor)
  const rows = history.filter(t => t.action !== "del").map(t => ({ ...t, links: history.filter(s => s.pred.includes(id(t))) }))
  rows.sort((a, b) => Buffer.from(a.key).compare(Buffer.from(b.key)) || order(a, b))
  const ops = change(rows).map(t => {
    const row = { key: t.key, id: ref(t), action: t.action === "inc" ? 5 : 1, links: t.links.sort(order).map(ref) }
    const number = t.delta ?? t.value.counter ?? t.value.int
    if (number === undefined) return { ...row, meta: [null, false, true].indexOf(t.value.bool ?? null) }
    const raw = sleb(number)
    return { ...row, meta: raw.length * 16 + (t.value?.counter ? 8 : 4), value: raw.toString("hex") }
  })
  const changes = history.map(t => ({ actor: actors.indexOf(t.actor), seq: t.seq, maxOp: t.start, deps: t.deps.map(index) }))
  return chunk(0, documentBody(changes, ops, { actors, heads, index: heads.map(index) })).toString("hex")
}

// Only the newest file crosses a process boundary. The scheduled branches and
// the late edit can be imported as changes. Any other change exists only in the
// file that holds it, unless a receiver route declares it as generated.
function harness(v, { generated = [], inject = () => {}, offers = {} }) {
  const left = branch(v, "bb", v.left).slice(v.base.length), right = branch(v, v.rightActor, v.right)
  const late = counterEdit(right, v.rightActor, v.late).slice(right.length)
  const inbox = new Map([...right, ...left, ...late, ...generated].map(t => [t.bytes, t]))
  const processes = [], saved = []
  let active = false, carried
  async function session(role, visit) {
    assert.equal(active, false, "opened a process before the last one closed")
    active = true
    const process = { role, trace: [], reads: [] }, counts = {}
    const at = processes.push(process) - 1
    let history, before, actor
    const capabilities = offers[role] ?? (role === "candidate" ? narrow : core)
    try {
      await visit({ capabilities, call: async ({ op, doc, ...fields }) => {
        assert.equal(doc, op === "reset" ? undefined : "a")
        let reply = null
        if (op === "create" || op === "load") {
          assert.equal(history, undefined)
          actor = fields.actor
          if (op === "load") {
            assert.equal(fields.data, saved.at(-1))
            delete fields.data
          }
          history = op === "load" ? carried : []
        } else if (op === "apply") {
          for (const change of fields.data) {
            assert.ok(inbox.has(change), "delivered a change that nobody scheduled or generated")
            assert.ok(!history.includes(inbox.get(change)), "delivered a change twice")
            history = [...history, inbox.get(change)]
          }
        } else if (op === "edit") {
          assert.equal(fields.do.length, 1)
          // Pinned JavaScript cannot increment a counter under a plain winner
          // and misreads unequal ones afterwards. Never ask a reference to.
          const [[action, [key]]] = fields.do
          if (role !== "candidate" && action === "inc") {
            const counters = values(counterCut(history).observation, key)
            assert.equal(typeof counters.at(-1), "number", "asked a reference to increment a plain winner")
            assert.equal(new Set(counters.filter(x => typeof x === "number")).size, 1, "asked a reference to increment unequal counters")
          }
          before = history
          history = counterEdit(before, actor, fields.do[0])
        } else if (op === "inspect") {
          reply = counterCut(history).observation
          process.reads.push(reply)
        } else if (op === "changes") {
          if (fields.since.length) {
            assert.deepEqual(fields.since, counterCut(before).observation.heads)
            op = "delta"
            delete fields.since
            process.authored = history.slice(before.length)
            assert.ok(!process.authored.some(t => inbox.has(t.bytes)), "authored a scheduled or generated change")
            reply = process.authored.map(bytes)
          } else reply = history.map(bytes)
        } else if (op === "save") {
          reply = document(history)
        } else assert.equal(op, "reset")
        process.trace.push([op, fields])
        counts[op] = (counts[op] ?? 0) + 1
        reply = inject({ at, role, call: `${op} ${counts[op]}`, reply, history, before, v, saved }) ?? reply
        if (op === "save") {
          carried = history
          saved.push(reply)
        }
        return reply
      } })
    } finally {
      active = false
    }
  }
  return { left, right: right.slice(v.base.length), late, processes, saved, session }
}

// A receiver route may import a generated edit only if it is exactly what the
// candidate authored live, at the same point of its own route.
async function run(v, order, writer, options = {}) {
  const generated = []
  if (writer === "rust") {
    const own = await run(v, order, "candidate")
    passed(own)
    generated.push(own.processes[2].authored)
    if (v.generateFresh) generated.push(own.processes[4].authored)
  }
  const h = harness(v, { ...options, generated: generated.flat() })
  const reader = writer === "rust" ? "candidate" : "rust"
  const peers = { candidate: "candidate", rust: "rust", profile: "counter-documents" }
  return { ...h, generated, result: await counterDocumentRoute(peers, v, order, writer, reader, h.session) }
}

const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.order} ${r.writer} ${r.stage}: ${r.error}`)
const check = [["inspect", {}], ["changes", { since: [] }]]
const apply = txs => [...txs.length ? [["apply", { data: txs.map(bytes) }]] : [], ...check]
const load = actor => [["load", { actor }], ...check]
const edit = e => [["edit", { do: [e] }], ["delta", {}], ...check]
const save = [["save", {}]]

test("five files carry both branch orders, a late edit and live or generated edits through six processes", async () => {
  for (const v of vectors) for (const order of ["forward", "reverse"]) for (const writer of ["candidate", "rust"]) {
    const route = await run(v, order, writer)
    passed(route)
    const { left, right, late, generated, processes, saved, result: r } = route
    const reader = writer === "rust" ? "candidate" : "rust"
    assert.deepEqual([r.id, r.order, r.writer, r.reader], [v.id, order, writer, reader])
    assert.deepEqual(processes.map(p => p.role), [writer, reader, writer, reader, writer, reader])
    const [first, second] = order === "forward" ? [left, right] : [right, left]
    const [next, fresh] = generated
    assert.deepEqual(processes.map(p => p.trace), [
      [["create", { actor: "ff" }], ...apply([...v.base, ...first]), ...save],
      [...load("ff"), ...second.flatMap(t => apply([t])), ...save],
      [...next ? [...load("ff"), ...apply(next)] : [...load("bb"), ...edit(v.next)], ...save],
      [...load(v.rightActor), ...apply(late), ...edit(v.last), ...save],
      [...fresh ? [...load("ff"), ...apply(fresh)] : [...load("bc"), ...edit(v.fresh)], ...save],
      load("ff"),
    ].map(steps => [["reset", {}], ...steps]), `${v.id} ${order} ${writer}`)
    assert.deepEqual(Object.entries(r.saves), files.map((key, i) => [key, saved[i]]))

    // The late edit knows its own branch alone, whoever delivers it.
    assert.equal(late.length, 1)
    assert.deepEqual(late[0].deps, counterCut([...v.base, ...right]).observation.heads)
    // Report only edits that a process authored, never generated ones.
    const credits = { next: processes[2].authored, last: processes[3].authored, fresh: processes[4].authored }
    for (const [key, txs] of Object.entries(credits)) {
      assert.equal(Object.hasOwn(r, key), !!txs, key)
      assert.deepEqual(r[key], txs?.map(bytes))
    }
    assert.deepEqual(Object.keys(credits).filter(key => !credits[key]),
      writer === "candidate" ? [] : v.generateFresh ? ["next", "fresh"] : ["next"])
  }
})

// Live values of a key in operation order, winner last. A number is a counter.
function values({ state, conflicts }, key) {
  const all = Object.values(conflicts["/" + key.replaceAll("~", "~0").replaceAll("/", "~1")] ?? {})
  if (!all.length && Object.hasOwn(state, key)) all.push(state[key])
  assert.deepEqual(state[key], all.at(-1))
  return all.map(x => "counter" in x ? Number(x.counter) : "int" in x ? x : Object.values(x)[0])
}

test("added vectors: every shared one, distinct names and a first file without raw values", async () => {
  const shared = counterVectors(42)
  assert.deepEqual(vectors.slice(0, shared.length), shared)
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  const raw = async (id, order) => (await run(find(id), order, "candidate")).saved.map(hex => {
    const { broken, chunks: [doc] } = inspectFile(Buffer.from(hex, "hex"))
    assert.deepEqual([...broken], [])
    return Buffer.from(doc.columns.get(0x57)).toString("hex")
  })
  for (const order of ["forward", "reverse"]) {
    assert.deepEqual(await raw("no-raw", order), ["", "", "7f", "7f01", "7f01"])
  }
  // By key bytes: b's rows, then a's. Not the order in which they were made.
  // 8192, -1, -128 | 64, -65, 127, 1, -1
  assert.equal((await raw("interleaved", "forward")).at(-1), "80c000" + "7f" + "807f" + "c000" + "bf7f" + "ff00" + "01" + "7f")
})

test("one counter keeps 62 increments and a delete as successors in a 64-change file", async () => {
  const { result, saved } = await run(find("many-successors"), "forward", "candidate")
  passed({ result })
  const { broken, chunks: [doc] } = inspectFile(Buffer.from(saved.at(-1), "hex"))
  assert.deepEqual([...broken], [])
  assert.equal(doc.changes.rows, 64)
  assert.deepEqual(doc.columns.get(0x80), [63, ...Array(62).fill(0)])
})

// Worked by hand from the edits, without the model: what each process reads
// last. The first differs by branch order. The last two are always equal.
const e = "\u00e9", combining = "e\u0301"
for (const [name, keys, left, right, ...rest] of [
  ["sum-reset", ["n"], [[71]], [[-58]], [[6]], [[6]], [[7]], [[70]]],
  ["shared-three", ["n"], [[1, 1]], [[10, 10]], [[11, 11]], [[7, 7]], [[27]], [[29]]],
  ["partial-counters", ["n"], [[1]], [[10]], [[1, 10]], [[6, 15]], [[6]], [[]]],
  ["null-over-counter", ["n"], [[4]], [[null]], [[4, null]], [[6]], [[6, false]], [[-1]]],
  ["overwritten", ["n"], [[0]], [[8]], [[0]], [[]], [[1]], [[2]]],
  ["revealed", ["n"], [[65]], [[]], [[65]], [[60]], [[null]], [[0]]],
  ["vanishing", ["n"], [[0, null]], [[0, null]], [[0, null]], [[0]], [[3]], [[3]]],
  ["mixed-zero", ["n"], [[3]], [[{ int: "3" }]], [[{ int: "3" }, 3]], [[3]], [[3]], [[4]]],
  ["typed", ["n"], [[3]], [[2]], [[3]], [[{ int: "3" }]], [[3]], [[0]]],
  ["delete-both", ["n"], [[1]], [[2]], [[2, 1]], [[]], [[4]], [[5]]],
  ["wide", ["n"], [[-4294967296]], [[-2147483649]], [[-4294967297]], [[-2147483650]], [[2147483644]], [[4294967291]]],
  ["interleaved", [e, combining], [[-1], [-1]], [[191], [8192]], [[126], [8192, -1]], [[127], [8192, -1]], [[127], []], [[126], []]],
  ["many-successors", ["n"], [[0]], [[-2]], [[-2]], [[0]], [[0]], [[]]],
  ["no-raw", ["n", "other"], [[], []], [[false], []], [[], []], [[-1], []], [[0], [null]], [[], [null]]],
]) test(`hand-worked files: ${name}`, async () => {
  for (const [order, first] of [["forward", left], ["reverse", right]]) for (const writer of ["candidate", "rust"]) {
    const route = await run(find(name), order, writer)
    passed(route)
    const expected = [first, ...rest, rest.at(-1)]
    assert.deepEqual(route.processes.map(p => keys.map(key => values(p.reads.at(-1), key))), expected, `${order} ${writer}`)
  }
})

// Read the same changes with different semantics. Heads, graph and exports stay
// right, so only the values can expose the fault.
const misread = change => ({ reply, history }) => {
  const { state, conflicts } = counterCut(history.map(t => ({ ...t, ...change(t, history) }))).observation
  return { ...reply, state, conflicts }
}
const keepPlain = misread((t, history) => t.action === "inc" && {
  pred: t.pred.filter(x => history.some(target => id(target) === x && target.value?.counter)),
})
const skip = actor => misread(t => t.action === "inc" && t.actor === actor && { delta: "0" })
const mapCounters = f => p => JSON.parse(JSON.stringify(p.reply), (_, x) => x?.counter ? f(x.counter) : x)
const stale = p => p.saved.at(-1)
const shorter = p => p.reply.slice(0, -1)
const nothing = () => []
const inc = t => t.action === "inc"
// Files whose history is right but whose rows are not. A reader that trusts
// them could show the right totals.
const folded = p => document(p.history, rows => rows.filter(t => !inc(t)).map(t => {
  const total = counterCut(p.history).observation.state[t.key]
  return { ...t, value: total, links: t.links.filter(s => !inc(s)) }
}))
const unlinked = p => document(p.history, rows => rows.map(t => ({ ...t, links: t.links.filter(s => !inc(s)) })))
const undeleted = p => document(p.history, rows => rows.map(t => ({ ...t, links: t.links.filter(inc) })))
const retyped = p => document(p.history, rows => rows.map(t => t.value?.counter ? { ...t, value: { int: t.value.counter } } : t))

// A process index fixes the roles: the candidate writes the even ones.
const faults = [
  ["a total saved as if it were assigned", "sum-reset", "forward", 0, "save 1", folded, "prepare:prefix:witness"],
  ["an increment that its counter does not name", "sum-reset", "forward", 0, "save 1", unlinked, "prepare:prefix:witness"],
  ["a delete missing from the first save", "no-raw", "forward", 0, "save 1", p => document(p.v.base), "prepare:prefix:witness"],
  ["an oversized save", "sum-reset", "forward", 0, "save 1", () => "00".repeat(4097), "prepare:prefix:save"],

  ["only the assigned value read from a file", "sum-reset", "forward", 1, "inspect 1", skip("bb"), "join:prefix:inspect"],
  ["raw values read in creation order", "interleaved", "reverse", 1, "inspect 1",
    p => ({ ...p.reply, state: { [e]: p.reply.state[combining], [combining]: p.reply.state[e] } }), "join:prefix:inspect"],
  ["normalized keys", "interleaved", "forward", 1, "inspect 1",
    p => ({ ...p.reply, state: { [e]: p.reply.state[e] } }), "join:prefix:inspect"],
  ["an increment taken for an assignment after loading", "interleaved", "forward", 1, "inspect 3",
    misread(t => inc(t) && t.actor === "0100" && { action: "put", value: { counter: t.delta } }), "join:delivery-1:inspect"],
  ["a delivery held back until its branch is complete", "interleaved", "forward", 1, "changes 2", shorter, "join:delivery-0:changes"],
  // The stale file shows the same total and lacks only a zero increment.
  ["a visually identical stale join", "typed", "forward", 1, "save 1", stale, "join:joined:witness"],

  ["equal counters merged on load", "shared-three", "forward", 2, "inspect 1", p => ({ ...p.reply, conflicts: {} }), "next:joined:inspect"],
  ["a counter lost under a plain winner", "null-over-counter", "forward", 2, "inspect 1", p => ({ ...p.reply, conflicts: {} }), "next:joined:inspect"],
  ["dependencies after their dependents", "interleaved", "forward", 2, "changes 1", p => p.reply.toReversed(), "next:joined:changes"],
  ["a change invented by a repeat put of the total", "sum-reset", "forward", 2, "delta 1", () => ["00"], "next:next:delta"],
  ["a zero increment without a change", "mixed-zero", "forward", 2, "delta 1", nothing, "next:next:delta"],
  ["a plain winner left by a live increment", "null-over-counter", "forward", 2, "inspect 2", keepPlain, "next:next:inspect"],
  ["an edit missing from its own save", "vanishing", "forward", 2, "save 1", stale, "next:next:witness"],

  ["a generated increment that kept a plain value", "vanishing", "forward", 3, "inspect 1", keepPlain, "resume:next:inspect"],
  ["a lost late increment", "sum-reset", "forward", 3, "inspect 2", misread(t => inc(t) && t.seq === 2 && { delta: "0" }), "resume:merged:inspect"],
  ["an overwritten counter revived by a late increment", "overwritten", "forward", 3, "inspect 2",
    misread(t => t.action === "put" && { pred: [] }), "resume:merged:inspect"],
  ["a late edit missing from the export", "typed", "forward", 3, "changes 2", shorter, "resume:merged:changes"],
  ["an edit authored without the late change", "shared-three", "forward", 3, "delta 1", ({ before, v }) =>
    [counterEdit(before.slice(0, -1), v.rightActor, v.last).at(-1).bytes], "resume:last:delta"],
  ["a save from before the late change", "wide", "reverse", 3, "save 1", stale, "resume:last:witness"],

  ["a counter loaded as an equal integer", "typed", "forward", 4, "inspect 1", mapCounters(n => ({ int: n })), "fresh:last:inspect"],
  ["a new author's zero increment without a change", "vanishing", "forward", 4, "delta 1", nothing, "fresh:fresh:delta"],
  ["an increment that hides the revealed counter", "null-over-counter", "forward", 4, "inspect 2",
    p => ({ ...p.reply, state: { ...p.reply.state, n: { bool: false } } }), "fresh:fresh:inspect"],
  ["a delete missing after many increments", "many-successors", "forward", 4, "save 1", undeleted, "fresh:fresh:witness"],
  ["counters saved as integers", "delete-both", "reverse", 4, "save 1", retyped, "fresh:fresh:witness"],

  ["a clamped final total", "wide", "forward", 5, "inspect 1", mapCounters(n => ({ counter: String(Math.min(n, 2147483647)) })), "return:fresh:inspect"],
  ["a final total wrapped to 32 bits", "wide", "reverse", 5, "inspect 1", mapCounters(n => ({ counter: String(n | 0) })), "return:fresh:inspect"],
  ["a final file that keeps the plain winner", "null-over-counter", "forward", 5, "inspect 1", keepPlain, "return:fresh:inspect"],
  ["changed bytes from the final load", "sum-reset", "forward", 5, "changes 1", p => [...shorter(p), p.reply.at(-1) + "00"], "return:fresh:changes"],
]
for (const [name, vector, order, at, call, fault, stage] of faults) test(`reject ${name}`, async () => {
  let injected = 0
  const { result, processes, saved } = await run(find(vector), order, at % 2 ? "rust" : "candidate", { inject: p => {
    if (p.at !== at || p.call !== call) return
    injected++
    const wrong = fault(p)
    assert.notDeepEqual(wrong, p.reply)
    return wrong
  } })
  assert.equal(injected, 1)
  assert.deepEqual([result.status, result.stage], ["failed", "candidate:" + stage], result.error)
  // A rejected reply or file never reaches another process.
  assert.equal(processes.length, at + 1)
  // The evidence is the file that the peer returned, unless it was oversized.
  assert.deepEqual(Object.values(result.saves), stage.endsWith(":save") ? saved.slice(0, -1) : saved)
})

test("a fault in any process is blamed there, in both roles", async () => {
  assert.deepEqual([...new Set(faults.map(f => f[3]))], [0, 1, 2, 3, 4, 5])
  for (const writer of ["candidate", "rust"]) for (let at = 0; at < 6; at++) {
    const { result, processes } = await run(find("sum-reset"), "forward", writer,
      { inject: p => p.at === at && p.call === "changes 1" ? shorter(p) : undefined })
    assert.equal(result.status, "failed")
    assert.ok(result.stage.startsWith(`${processes[at].role}:${["prepare", "join", "next", "resume", "fresh", "return"][at]}:`), result.stage)
    assert.ok(result.stage.endsWith(":changes"), result.stage)
    assert.equal(processes.length, at + 1)
  }
})

test("a reference must agree with a generated edit before the candidate loads it", async () => {
  const { result, processes } = await run(find("vanishing"), "forward", "rust",
    { inject: p => p.at === 2 && p.call === "inspect 2" ? keepPlain(p) : undefined })
  assert.deepEqual([result.status, result.stage], ["failed", "rust:next:next:inspect"], result.error)
  assert.equal(processes.length, 3)
  assert.ok(!Object.hasOwn(result, "next"))
})

test("a refused edit, load or save fails, and a broken peer does not", async () => {
  for (const [at, call, stage] of [[2, "edit 1", "next:edit"], [2, "load 1", "next:load"], [4, "save 1", "fresh:fresh:save"], [3, "apply 1", "resume:apply"]]) {
    for (const status of ["failed", "infrastructure-error"]) {
      const { result } = await run(find("null-over-counter"), "forward", at % 2 ? "rust" : "candidate", { inject: p => {
        if (p.at === at && p.call === call) throw Object.assign(Error("request rejected"), { status })
      } })
      assert.deepEqual([result.status, result.stage], [status, "candidate:" + stage])
    }
  }
})

const without = all => all.map(c => all.filter(x => x !== c))

test("each session must offer the profile that was scheduled", async () => {
  const v = find("sum-reset")
  for (const [role, sets] of [["candidate", [[], core, ...without(narrow)]], ["rust", [narrow, ...without(core)]]]) {
    for (const capabilities of sets) {
      const { result } = await run(v, "forward", "candidate", { offers: { [role]: capabilities } })
      assert.deepEqual([result.status, result.stage], ["failed", `${role}:${role === "rust" ? "join" : "prepare"}:hello`])
    }
  }
  passed(await run(v, "forward", "candidate", { offers: { candidate: [...without(core)[0], ...narrow] } }))
})

test("neither counter changes alone nor other document profiles opt in", async () => {
  const others = ["register-documents@1", "nested-map-documents@1", "root-list-null-bool@1", "root-list-documents@1"]
  for (const capabilities of [[], ...without(narrow), ...without(core), [...others, narrow[0]], [...others, narrow[1]]]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const report = await counterDocuments("control", { version: "1", command }, 42)
    assert.equal(report.status, "unsupported", report.error)
    assert.deepEqual(report.results, [])
    assert.ok(!Object.hasOwn(report, "passed"))
  }
})
