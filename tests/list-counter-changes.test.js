import assert from "node:assert/strict"
import test from "node:test"
import { listCounterChanges, listCounterRoute, listCounterVectors } from "../runner/list-counter-changes.js"
import { listCounterCut, listCounterEdit } from "../runner/list-counter-model.js"

const vectors = listCounterVectors(42)
const find = id => vectors.find(v => v.id === id)
const core = ["core@1", "list@1", "counter@1", "changes@1", "conflicts@1"]
const narrow = ["list-counters@1"]
const bytes = tx => tx.bytes
const id = tx => `${tx.start}@${tx.actor}`
const keyOf = v => v.base[0].key
const escape = key => key.replaceAll("~", "~0").replaceAll("/", "~1")
const pointer = (key, i) => `/${escape(key)}/${i}`

// Each item as its live values in operation order, winner last, or as the value
// itself without a conflict. A number is a counter.
function items({ state, conflicts }, key) {
  const brief = x => "counter" in x ? Number(x.counter) : "int" in x ? x : Object.values(x)[0]
  const pairs = new Map(Object.entries(conflicts))
  const list = state[key].list.map((value, i) => {
    const all = Object.values(pairs.get(pointer(key, i)) ?? { only: value })
    pairs.delete(pointer(key, i))
    assert.deepEqual(value, all.at(-1))
    return all.length > 1 ? all.map(brief) : brief(value)
  })
  assert.equal(pairs.size, 0, "a conflict without an item")
  return list
}

// Pinned references misread or refuse these edits, so a route must leave them
// to the candidate or generate them. Otherwise it would blame the candidate.
function assertReferenceCan([action, [key, i], value], observation) {
  if (action === "insert") assert.ok(!("int" in value), "asked a reference to insert an integer")
  if (action !== "inc") return
  const live = [items(observation, key)[i]].flat()
  const counters = live.slice(live.findIndex(x => typeof x === "number"))
  assert.ok(counters.every(x => typeof x === "number"), "asked a reference to remove a plain value above a counter")
  assert.equal(new Set(counters).size, 1, "asked a reference to increment unequal counters")
}

// Each process can import only the base, changes already exported by a live
// edit and, in a receiver route, the generated edits. Nothing else is shared.
// Faults can replace a reply (inject) or the edit that is carried out (aim).
function harness(v, { generated = [], inject = () => {}, aim = () => {}, offers = {} }) {
  const inbox = new Map([...v.base, ...generated].map(tx => [tx.bytes, tx]))
  const processes = [], log = []
  async function session(role, visit) {
    const process = { role, reads: [], edits: [], deliveries: 0 }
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
        if (role !== "candidate") assertReferenceCan(edit, listCounterCut(history).observation)
        before = history
        history = listCounterEdit(before, process.actor, aim({ ...process, history }, edit) ?? edit)
        process.edits.push(edit)
      } else if (op === "inspect") {
        reply = listCounterCut(history).observation
        process.reads.push(reply)
      } else if (op === "changes") {
        if (since.length) {
          assert.deepEqual(since, listCounterCut(before).observation.heads)
          const delta = history.slice(before.length)
          for (const tx of delta) {
            assert.ok(!inbox.has(tx.bytes), "authored a base or generated change")
            inbox.set(tx.bytes, tx)
          }
          reply = delta.map(bytes)
          before = undefined
        } else reply = listCounterCut(history).batch
      } else assert.equal(op, "reset")
      return inject({ ...process, op, since, reply, history }) ?? reply
    } })
  }
  return { session, processes, log, inbox }
}

// A receiver route may import a generated edit only if that is exactly what a
// live author exported at the same point of the candidate's own route. A twin
// gets just the increment that way and must author the follow-up itself.
async function run(v, writer, options = {}) {
  let own
  if (writer === "rust") {
    own = await run(v, "candidate")
    passed(own)
    const { next, fresh } = own.result
    const generated = [...v.twin ? next.slice(0, 1) : next, ...v.generateFresh ? fresh : []]
    options = { ...options, generated: generated.map(change => own.inbox.get(change)) }
  }
  const h = harness(v, options), reader = writer === "rust" ? "candidate" : "rust"
  const peers = { candidate: "candidate", rust: "rust", profile: "list-counters" }
  const result = await listCounterRoute(peers, v, "fork", writer, reader, h.session)
  return { ...h, result, next: own?.result.next ?? result.next, fresh: own?.result.fresh ?? result.fresh }
}

const passed = ({ result }) => assert.equal(result.status, "passed", `${result.id} ${result.stage}: ${result.error}`)
const failedAt = ({ result }, stage, status = "failed") => assert.deepEqual([result.status, result.stage], [status, stage], result.error)
const onCandidate = f => (p, edit) => p.role === "candidate" ? f(p, edit) : undefined

test("live authors, a received twin or generated edits, crossed deliveries and a fresh author", async () => {
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  assert.ok(vectors.some(v => v.twin) && vectors.some(v => v.generateFresh))
  for (const v of vectors) for (const [a, b] of [["candidate", "rust"], ["rust", "candidate"]]) {
    const route = await run(v, a)
    passed(route)
    const { result: r, next, fresh, processes, log } = route
    const own = a === "candidate", base = v.base.map(bytes)
    assert.equal(Object.hasOwn(r, "next"), own, "only the candidate authors next")
    assert.equal(Object.hasOwn(r, "follow"), !own && Boolean(v.twin))
    assert.equal(Object.hasOwn(r, "fresh"), own || !v.generateFresh)
    assert.ok(!Object.hasOwn(r, "probe"))
    const edits = (role, actor, list) => list.map(edit => [role, actor, "edit", edit])
    const apply = (role, actor, ...batches) => batches.filter(x => x.length).map(x => [role, actor, "apply", x])
    const singly = list => list.map(x => [x])
    assert.deepEqual(log, [
      ...apply(a, "bb", base),
      ...edits(a, "bb", v.left),
      ...apply(b, v.rightActor, base),
      ...edits(b, v.rightActor, v.right),
      ...apply(a, "bb", ...singly(r.right)),
      ...own ? edits(a, "bb", v.next) : v.twin ? [
        // The same actor at the same cut, in the candidate's process.
        ...apply(b, "bb", [...base, ...r.left, ...r.right], next.slice(0, 1)),
        ...edits(b, "bb", v.next.slice(1)),
        ...apply(a, "bb", next),
      ] : apply(a, "bb", ...singly(next)),
      // Late is concurrent with next: its author has seen neither left nor next.
      ...edits(b, v.rightActor, [v.late]),
      ...apply(b, v.rightActor, [...r.left, ...next]),
      ...apply(a, "bb", r.late),
      ...edits(b, v.rightActor, [v.last]),
      ...apply(a, "bb", r.last),
      ...apply(a, "bc", [...base, ...r.right, ...r.late, ...r.left, ...next, ...r.last]),
      ...own || !v.generateFresh ? edits(a, "bc", v.fresh) : apply(a, "bc", fresh),
      ...apply(a, "bb", fresh),
      ...apply(b, v.rightActor, fresh),
    ], v.id)
    const twin = !own && v.twin ? ["bb"] : []
    assert.deepEqual(processes.map(p => p.actor), ["bb", v.rightActor, ...twin, "bc"])
    for (const p of [processes[0], processes[1]]) assert.deepEqual(p.reads.at(-1), processes.at(-1).reads.at(-1))
    if (twin.length) {
      assert.deepEqual(r.follow, next.slice(1))
      assert.equal(processes[2].reads.length, 2 + r.follow.length)
    }
  }
})

test("a twin pairs an increment that removes a plain value with a later item as the next target", () => {
  for (const v of vectors.filter(v => v.twin)) {
    assert.equal(v.next.length, 2)
    const [[action, [key, at]], [, [, target]]] = v.next
    assert.deepEqual([action, v.right], ["inc", []])
    const joined = v.left.reduce((h, edit) => listCounterEdit(h, "bb", edit), v.base)
    const live = items(listCounterCut(joined).observation, key)[at]
    assert.deepEqual(live.map(x => typeof x === "number"), [true, false, true])
    assert.ok(target > at)
  }
})

// What bb reads after left, right, next, late, last and the return.
function milestones(v, writer, { processes, result, next }) {
  const reads = processes[0].reads
  const received = v.twin ? 1 : next.length
  let at = v.left.length
  const steps = [at, at += result.right.length, at += writer === "candidate" ? v.next.length : received, ++at, ++at, ++at]
  assert.equal(reads.length, at + 1)
  return steps.map(i => items(reads[i], keyOf(v)))
}

// Worked by hand from the edits, without the model.
const t = true, f = false, n = null, int = x => ({ int: String(x) })
for (const [name, expected] of [
  ["counted-once", [[[0, n, 0], t, f, n], [[0, n, 0], t, f, n], [[1, 1], t, n], [[1, 1], t, t], [[1, 1], f, t, t], [[1, 1], t, t]]],
  ["zero-once", [[[3, int(3), 3], f], [[3, int(3), 3], f], [[3, 3], t], [t], [n], [int(5)]]],
  ["hidden-counter", [[4, f], [[4, n], f], [6, t], [[6, f], t], [[6, f], t, n], [-1, n]]],
  ["partial-late", [[1, t], [f, [1, 10], t], [f, [6, 15], t], [f, [6, 17], t], [f, 6, t], [f, 6, n, t]]],
  ["deleted-late", [[t], [t], [f], [f], [1, f], [2, f]]],
  ["replaced-late", [[0, t], [0, t], [0, n, t], [0, n, t], [0, n, t], [1, n, t]]],
  ["emptied-slot", [[[0, n], t], [[0, n], t], [0, f, t], [f, t], [n, t], [n, 1, t]]],
  ["shifted-sum", [[71, t], [n, 6, t], [n, 6, t], [n, -58, t], [n, int(-58), t], [n, -58, n, t]]],
  ["plain-lowest", [[[n, 2, 2], t], [[n, 2, 2], t], [[2, 2], n], [[5, 5], n], [5, n], [0]]],
  ["wide-total", [[2147483648, f], [4294967295, f], [2147483647, f], [-1, f], [-2147483649, f], [-2147483648, f]]],
  ["typed-insert", [[f], [f], [0, f], [0, t], [0, t], [int(0), t]]],
]) test(`hand-worked items: ${name}`, async () => {
  const v = find(name)
  for (const writer of ["candidate", "rust"]) {
    const route = await run(v, writer)
    passed(route)
    assert.deepEqual(milestones(v, writer, route), expected)
  }
})

test("seeded items are plain running sums", async () => {
  for (let seed = 0; seed < 20; seed++) {
    const v = listCounterVectors(seed).find(v => v.id === `seeded-${seed}`)
    const key = keyOf(v)
    const by = ([action, path, value], i) => {
      assert.deepEqual([action, path], ["inc", [key, i]])
      return Number(value)
    }
    const [[left], [insert, right], [next], [fresh, blank]] = [v.left, v.right, v.next, v.fresh]
    assert.deepEqual([insert.slice(0, 2), blank], [["insert", [key, 0]], ["insert", [key, 1], { bool: false }]])
    let a = Number(v.base[1].value.counter), b = Number(insert[2].counter)
    const expected = [
      [a += by(left, 0), t], [b, a += by(right, 1), t], [b, a += by(next, 1), t],
      [b += by(v.late, 0), a, t], [b, a += by(v.last, 1), t], [b += by(fresh, 0), f, a, t],
    ]
    for (const writer of ["candidate", "rust"]) {
      const route = await run(v, writer)
      passed(route)
      assert.deepEqual(milestones(v, writer, route), expected)
    }
  }
})

// The live index that automerge#1847 describes: a local increment that removes
// a plain value above one counter and below another counts the item twice. Later
// indices resolve one item early. Received increments and reloads are correct.
function countedTwice({ actor, edits, history }) {
  const edit = edits.findLast(([action]) => action === "inc")
  const inc = history.findLast(tx => tx.actor === actor && tx.action === "inc")
  if (!edit || !inc) return
  const counters = inc.pred.map(ref => Boolean(history.find(tx => id(tx) === ref).value?.counter))
  if (/10+1/.test(counters.map(Number).join(""))) return edit[1][1]
}
const aimEarly = onCandidate((p, [action, [key, i], ...rest]) => {
  const at = countedTwice(p)
  return at !== undefined && i > at ? [action, [key, i - 1], ...rest] : undefined
})
// The pinned Rust build repeats the item within the old length. JavaScript
// keeps its state right and repeats only the conflict.
const repeat = withState => onCandidate(p => {
  const at = p.op === "inspect" ? countedTwice(p) : undefined
  if (at === undefined) return
  const [[key, { list }]] = Object.entries(p.reply.state)
  const conflicts = { ...p.reply.conflicts, [pointer(key, at + 1)]: p.reply.conflicts[pointer(key, at)] }
  const state = withState ? { [key]: { list: list.toSpliced(at, 0, list[at]).slice(0, list.length) } } : p.reply.state
  return { ...p.reply, state, conflicts }
})

// The neighbor's change that a follow-up writes when its index is one early.
function neighbor(v) {
  const joined = [...v.left, v.next[0]].reduce((h, edit) => listCounterEdit(h, "bb", edit), v.base)
  const [action, [key, i], ...rest] = v.next[1]
  return listCounterEdit(joined, "bb", [action, [key, i - 1], ...rest]).slice(joined.length).map(bytes)
}

for (const v of vectors.filter(v => v.twin)) {
  const [key, at] = v.next[0][1]
  for (const [surface, inject, difference] of [
    ["state", repeat(true), `$/state/${escape(key)}/list/${at + 1}`],
    ["conflict", repeat(false), `$/conflicts/${escape(pointer(key, at + 1))}`],
  ]) test(`an item counted twice in its ${surface} is a misread and the next change shows its reach: ${v.id}`, async () => {
    const { next } = (await run(v, "candidate")).result
    const route = await run(v, "candidate", { inject, aim: aimEarly })
    failedAt(route, "candidate:next:0:inspect")
    assert.ok(route.result.error.startsWith("difference at " + difference), route.result.error)
    assert.deepEqual(route.result.probe, { expected: next.slice(1), actual: neighbor(v) })
    assert.notDeepEqual(neighbor(v), next.slice(1))
    assert.ok(!Object.hasOwn(route.result, "next"))
    // The probe is the last request. Nobody receives it or the increment.
    assert.deepEqual(route.log.slice(-2), v.next.map(edit => ["candidate", "bb", "edit", edit]))
    assert.deepEqual(route.processes.map(p => p.actor), ["bb", v.rightActor])
    // With the increment received instead, the same candidate is right.
    passed(await run(v, "rust", { inject, aim: aimEarly }))
  })

  test(`a wrong target fails without any misread: ${v.id}`, async () => {
    const route = await run(v, "candidate", { aim: aimEarly })
    failedAt(route, "candidate:next:1:delta")
    assert.match(route.result.error, /\$\/delta\/0/)
    assert.ok(!Object.hasOwn(route.result, "probe"))
  })

  test(`a misread with the right next target still fails: ${v.id}`, async () => {
    const { next } = (await run(v, "candidate")).result
    const route = await run(v, "candidate", { inject: repeat(true) })
    failedAt(route, "candidate:next:0:inspect")
    assert.deepEqual(route.result.probe, { expected: next.slice(1), actual: next.slice(1) })
  })

  test(`a fault on receipt alone fails only the twin: ${v.id}`, async () => {
    const received = p => p.actor === "bb" && !p.edits.length && p.deliveries === 2
    const stale = onCandidate(p => {
      if (p.op !== "inspect" || !received(p)) return
      const { state, conflicts } = listCounterCut(p.history.slice(0, -1)).observation
      return { ...p.reply, state, conflicts }
    })
    const early = onCandidate((p, [action, [key, i], ...rest]) => received(p) ? [action, [key, i - 1], ...rest] : undefined)
    passed(await run(v, "candidate", { inject: stale, aim: early }))
    failedAt(await run(v, "rust", { inject: stale }), "candidate:fresh:increment:inspect")
    const route = await run(v, "rust", { aim: early })
    failedAt(route, "candidate:fresh:follow:0:delta")
    assert.ok(!Object.hasOwn(route.result, "follow"))
    assert.ok(!Object.hasOwn(route.result, "probe"))
  })

  test(`a misread after the follow-up is not probed: ${v.id}`, async () => {
    const after = onCandidate(p => p.op === "inspect" && p.edits.at(-1) === v.next[1] ? { ...p.reply, conflicts: {} } : undefined)
    const own = await run(v, "candidate", { inject: after })
    failedAt(own, "candidate:next:1:inspect")
    assert.ok(!Object.hasOwn(own.result, "probe"))
    failedAt(await run(v, "rust", { inject: after }), "candidate:fresh:follow:0:inspect")
  })
}

test("an interrupted probe retains the original live observation failure", async () => {
  for (const status of ["failed", "infrastructure-error"]) {
    const inject = onCandidate(p => {
      if (p.op === "edit" && p.edits.length === 2) throw Object.assign(Error("probe interrupted"), { status })
      return repeat(true)(p)
    })
    const route = await run(find("counted-once"), "candidate", { inject })
    failedAt(route, "candidate:next:0:probe:edit", status)
    assert.equal(route.result.firstFailure.stage, "candidate:next:0:inspect")
    assert.match(route.result.firstFailure.error, /difference at/)
    assert.ok(!route.result.probe)
  }
})

test("a probe keeps only a single change of bounded size", async () => {
  const v = find("counted-once"), limit = "0".repeat(8192)
  for (const [reply, actual] of [[[], null], [["00", "00"], null], [[limit + "00"], null], [[limit], [limit]]]) {
    const inject = onCandidate(p => p.since?.length && p.edits.length === 2 ? reply : repeat(true)(p))
    const { result } = await run(v, "candidate", { inject })
    failedAt({ result }, "candidate:next:0:inspect")
    assert.deepEqual(result.probe.actual, actual)
  }
})

test("only a misread in a designated pair is probed", async () => {
  const blank = onCandidate(p => p.op === "inspect" && p.edits.at(-1)?.[0] === "inc" ? { ...p.reply, state: {} } : undefined)
  const hidden = await run(find("hidden-counter"), "candidate", { inject: blank })
  failedAt(hidden, "candidate:next:0:inspect")
  assert.ok(!Object.hasOwn(hidden.result, "probe"))
  // A wrong export is a failure of its own and ends the route at once.
  const short = onCandidate(p => p.op === "changes" && !p.since.length && p.edits.length ? p.reply.slice(0, -1) : undefined)
  const exported = await run(find("counted-once"), "candidate", { inject: short })
  failedAt(exported, "candidate:next:0:changes")
  assert.ok(!Object.hasOwn(exported.result, "probe"))
  assert.equal(exported.log.filter(([, , op]) => op === "edit").length, 1)
})

// Read the same changes with different semantics. Heads, graph and exports stay
// right, so only the values can expose the fault.
const misread = change => p => {
  if (p.op !== "inspect") return
  const { state, conflicts } = listCounterCut(p.history.map(tx => ({ ...tx, ...change(tx, p) }))).observation
  return { ...p.reply, state, conflicts }
}
const mapCounters = f => p => p.op === "inspect" ? JSON.parse(JSON.stringify(p.reply), (_, x) => x?.counter ? f(x.counter) : x) : undefined
const delta = f => p => p.since?.length ? f(p) : undefined
const latest = p => p.history.at(-1)
const others = (tx, p) => tx.action === "inc" && tx.actor !== p.actor
const loseOthers = misread((tx, p) => others(tx, p) && { delta: "0" })
const keepPlain = misread((tx, p) => tx.action === "inc" && {
  pred: tx.pred.filter(x => p.history.some(target => id(target) === x && target.value?.counter)),
})
const winnerAlone = misread(tx => tx.action === "inc" && { pred: tx.pred.slice(-1) })
const unwritten = when => delta(p => when(latest(p), p) ? [] : undefined)
const spurious = delta(p => p.reply.length ? undefined : ["00"])

for (const [name, fault, writer, stage, inject] of [
  ["zero-once", "zero increment dropped", "candidate", "next:0:delta", unwritten(tx => tx.action === "inc")],
  ["zero-once", "only the winner deleted", "rust", "late:0:inspect", misread(tx => tx.action === "del" && { pred: tx.pred.slice(-1) })],
  ["hidden-counter", "plain winner left by an increment", "candidate", "next:0:inspect", keepPlain],
  ["hidden-counter", "conflict at the index before the delete", "candidate", "joined:0:inspect", p => {
    const pair = p.op === "inspect" && p.history.length > 6 && p.reply.conflicts["/a~1~0/0"]
    if (pair) return { ...p.reply, conflicts: { "/a~1~0/1": pair } }
  }],
  ["hidden-counter", "fresh increment without a change", "candidate", "fresh:fresh:0:delta", unwritten((tx, p) => p.actor === "bc" && tx.action === "inc")],
  ["hidden-counter", "stale Boolean on receiving the revealing increment", "rust", "return:inspect", p => {
    if (p.op === "inspect" && latest(p).actor === "bc") {
      const [, ...rest] = p.reply.state["a/~"].list
      return { ...p.reply, state: { "a/~": { list: [{ bool: false }, ...rest] } } }
    }
  }],
  ["partial-late", "loser read after an increment of unequal counters", "candidate", "next:0:inspect", p => {
    const pair = p.op === "inspect" && latest(p).action === "inc" && p.reply.conflicts["/a~1~0/1"]
    if (pair) return { ...p.reply, state: { "a/~": { list: p.reply.state["a/~"].list.with(1, Object.values(pair)[0]) } } }
  }],
  ["partial-late", "late increment added to a counter it does not name", "candidate", "late:inspect", misread(tx => tx.action === "inc" && tx.actor === "bb00" && { pred: ["4@bb", ...tx.pred] })],
  ["deleted-late", "increment revived a deleted item", "candidate", "joined:0:inspect", misread((tx, p) => tx.action === "del" && p.history.some(x => others(x, p)) && { pred: [] })],
  ["replaced-late", "increment added to the replacement", "candidate", "joined:0:inspect", misread((tx, p) => others(tx, p) && { pred: ["4@bb"] })],
  ["replaced-late", "replacement kept an incremented counter", "rust", "joined:inspect", misread((tx, p) => tx.action === "put" && tx.actor !== p.actor && { pred: [] })],
  ["replaced-late", "repeat put after an ignored increment", "rust", "last:0:delta", spurious],
  ["emptied-slot", "plain value left by a received increment", "rust", "joined:inspect", keepPlain],
  ["emptied-slot", "emptied item still shown", "candidate", "late:inspect", misread((tx, p) => tx.action === "del" && tx.actor !== p.actor && { pred: [] })],
  ["shifted-sum", "lost concurrent increment", "candidate", "joined:1:inspect", loseOthers],
  ["shifted-sum", "lost concurrent increment", "rust", "joined:inspect", loseOthers],
  ["shifted-sum", "repeat put compared with the first assignment", "candidate", "next:0:delta", spurious],
  ["shifted-sum", "integer taken for an equal counter", "rust", "last:0:delta", unwritten(tx => tx.value?.int)],
  ["shifted-sum", "counter taken for an equal integer", "candidate", "fresh:fresh:0:delta", unwritten((tx, p) => p.actor === "bc" && tx.value?.counter)],
  ["plain-lowest", "increment of the winner alone", "candidate", "next:0:inspect", winnerAlone],
  ["plain-lowest", "increment of the winner alone", "rust", "late:0:inspect", winnerAlone],
  ["wide-total", "total wrapped to 32 bits", "candidate", "left:0:inspect", mapCounters(x => ({ counter: String(x | 0) }))],
  ["wide-total", "negative total clamped", "candidate", "last:inspect", mapCounters(x => ({ counter: String(Math.max(Number(x), -2147483648)) }))],
  ["typed-insert", "counter taken for an equal integer", "candidate", "next:1:delta", unwritten(tx => tx.value?.counter)],
  ["typed-insert", "zero increment dropped", "rust", "last:0:delta", unwritten(tx => tx.action === "inc")],
  ["typed-insert", "counter read as an integer", "rust", "joined:inspect", mapCounters(x => ({ int: x }))],
  ["seeded-42", "increments counted twice by a fresh import", "candidate", "fresh:base:inspect", misread((tx, p) => p.actor === "bc" && tx.action === "inc" && { delta: String(2 * tx.delta) })],
  ["seeded-42", "return missing from the export", "rust", "return:changes", p => p.deliveries === 3 && p.since?.length === 0 ? p.reply.slice(0, -1) : undefined],
]) test(`list counter route, ${writer} first, rejects ${fault}: ${name}`, async () => {
  failedAt(await run(find(name), writer, { inject: onCandidate(inject) }), "candidate:" + stage)
})

test("an inserted integer must be written as an integer", async () => {
  const aim = onCandidate((p, [action, path, value]) => value?.int ? [action, path, { counter: value.int }] : undefined)
  failedAt(await run(find("typed-insert"), "candidate", { aim }), "candidate:next:0:delta")
})

test("a reference must agree with the generated edit before the candidate receives it", async () => {
  const route = await run(find("hidden-counter"), "rust", { inject: p => p.role === "rust" ? keepPlain(p) : undefined })
  failedAt(route, "rust:predicted:0:inspect")
  assert.equal(route.log.filter(([role, , op]) => role === "candidate" && op === "apply").length, 1)
})

test("a refused edit fails and a broken peer does not", async () => {
  const v = find("counted-once")
  for (const status of ["failed", "infrastructure-error"]) {
    const refuse = action => onCandidate(p => {
      if (p.op === "edit" && p.actor === "bb" && p.edits.at(-1)[0] === action) throw Object.assign(Error("edit: request rejected"), { status })
    })
    failedAt(await run(v, "candidate", { inject: refuse("inc") }), "candidate:next:0:edit", status)
    failedAt(await run(v, "candidate", { inject: refuse("del") }), "candidate:next:1:edit", status)
    failedAt(await run(v, "rust", { inject: refuse("del") }), "candidate:fresh:follow:0:edit", status)
    // A twin never asks for the increment itself.
    passed(await run(v, "rust", { inject: refuse("inc") }))
  }
})

test("each session must offer the profile that was scheduled", async () => {
  const v = find("counted-once"), partial = core.map(c => core.filter(x => x !== c))
  for (const candidate of [[], core, ...partial]) {
    failedAt(await run(v, "candidate", { offers: { candidate } }), "candidate:hello")
  }
  for (const rust of [narrow, ...partial]) failedAt(await run(v, "candidate", { offers: { rust } }), "rust:hello")
  for (const caps of partial) passed(await run(v, "candidate", { offers: { candidate: [...caps, ...narrow] } }))
})

test("neither partial core nor another profile promises list counter exchange", async () => {
  const others = ["root-list-null-bool@1", "root-counters@1", "register-root-bool@1", "nested-maps@1", "register-histories@1"]
  for (const capabilities of [others, ...core.map(c => core.filter(x => x !== c))]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const report = await listCounterChanges("control", { command, version: "1" }, 42)
    assert.equal(report.status, "unsupported", report.error)
    assert.deepEqual(report.results, [])
    assert.ok(!Object.hasOwn(report, "passed"))
  }
})
