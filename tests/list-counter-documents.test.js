import assert from "node:assert/strict"
import test from "node:test"
import { deflateRawSync } from "node:zlib"
import { chunk, DEFLATE, documentBody, inspectFile, sleb } from "../runner/format.js"
import { listCounterVectors } from "../runner/list-counter-changes.js"
import { listCounterDocumentRoute, listCounterDocuments, listCounterDocumentVectors } from "../runner/list-counter-documents.js"
import { listCounterCut, listCounterEdit } from "../runner/list-counter-model.js"

const vectors = listCounterDocumentVectors(42)
const find = id => vectors.find(v => v.id === id)
const core = ["core@1", "binary@1", "list@1", "counter@1", "changes@1", "conflicts@1"]
const narrow = ["list-counters@1", "list-counter-documents@1"]
const files = ["prefix", "joined", "next", "continued", "last", "finished"]
const labels = ["prepare", "join", "next", "continue", "resume", "fresh", "return"]
const orders = ["forward", "reverse"], writers = ["candidate", "rust"]
const bytes = tx => tx.bytes
const id = tx => `${tx.start}@${tx.actor}`
const inc = tx => tx.action === "inc"
const keyOf = v => v.base[0].key
const escape = key => key.replaceAll("~", "~0").replaceAll("/", "~1")
const pointer = (key, i) => `/${escape(key)}/${i}`
const branch = (v, actor, edits) => edits.reduce((h, e) => listCounterEdit(h, actor, e), v.base)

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

// Walk the insertion tree, rather than the model's visible slots, so deleted
// items keep their rows. Puts and increments follow their slot by operation ID,
// and deletes appear only as successors. This is a synthetic carrier, not
// adapter evidence.
function document(history, change = rows => rows, edit = columns => columns) {
  const { heads } = listCounterCut(history).observation
  const actors = [...new Set(history.map(t => t.actor))].sort()
  const index = h => history.findIndex(t => t.hash === h)
  const ref = t => [actors.indexOf(t.actor), t.start]
  const named = elem => elem === "_head" ? [null, 0] : ref(history.find(t => id(t) === elem))
  const order = (a, b) => a.start - b.start || actors.indexOf(a.actor) - actors.indexOf(b.actor)
  const at = (elem, ...actions) => history.filter(t => t.elem === elem && actions.includes(t.action)).sort(order)
  const subtree = elem => at(elem, "insert").reverse().flatMap(t => [t, ...at(id(t), "put", "inc"), ...subtree(id(t))])
  const list = history.find(t => t.action === "makeList")
  const rows = [list, ...subtree("_head")].map(t => ({ ...t, links: history.filter(s => s.pred.includes(id(t))) }))
  const ops = change(rows).map(t => {
    const create = t.action === "makeList"
    const row = { ...(create ? { key: t.key } : { obj: ref(list), elem: named(t.elem) }),
      id: ref(t), insert: t.action === "insert", action: create ? 2 : inc(t) ? 5 : 1, links: t.links.sort(order).map(ref) }
    const number = t.delta ?? t.value?.counter ?? t.value?.int
    if (number === undefined) return { ...row, meta: [null, false, true].indexOf(t.value?.bool ?? null) }
    const raw = sleb(number)
    return { ...row, meta: raw.length * 16 + (t.value?.counter ? 8 : 4), value: raw.toString("hex") }
  })
  const changes = history.map(t => ({ actor: actors.indexOf(t.actor), seq: t.seq, maxOp: t.start, deps: t.deps.map(index) }))
  return chunk(0, documentBody(changes, ops, { actors, heads, index: heads.map(index), edit })).toString("hex")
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

// Only the newest file crosses a process boundary. The branches and the late
// edit can be imported as changes. Any other change exists only in the file
// that holds it, except that a reference can receive the one edit that is
// generated for it, which must be what the same actor would author right there.
// Faults can replace a reply (inject) or the edit that is carried out (aim).
async function run(v, order, writer, { inject = () => {}, aim = () => {}, offers = {} } = {}) {
  const reader = writer === "rust" ? "candidate" : "rust"
  const left = branch(v, "bb", v.left).slice(v.base.length), all = branch(v, v.rightActor, v.right)
  const right = all.slice(v.base.length), late = listCounterEdit(all, v.rightActor, v.late).slice(all.length)
  const inbox = new Map([...v.base, ...left, ...right, ...late].map(tx => [tx.bytes, tx]))
  const processes = [], saved = []
  let active = false, carried
  async function session(role, visit) {
    assert.equal(active, false, "opened a process before the last one closed")
    active = true
    const process = { role, trace: [], reads: [], edits: [], authored: [], generated: [] }, counts = {}
    const at = processes.push(process) - 1
    const predicted = role === "candidate" ? undefined : at === 2 ? ["bb", v.next] : at === 5 && v.generateFresh ? ["bc", v.fresh] : undefined
    let history, before
    try {
      await visit({ capabilities: offers[role] ?? (role === "candidate" ? narrow : core), call: async ({ op, doc, ...fields }) => {
        assert.equal(doc, op === "reset" ? undefined : "a")
        let reply = null
        if (op === "create" || op === "load") {
          assert.equal(history, undefined)
          process.actor = fields.actor
          if (op === "load") {
            assert.equal(fields.data, saved.at(-1))
            delete fields.data
          }
          history = op === "load" ? carried : []
        } else if (op === "apply") {
          for (const change of fields.data) {
            let tx = inbox.get(change)
            if (!tx) {
              assert.ok(predicted, "delivered a change that nobody scheduled or generated")
              tx = listCounterEdit(history, ...predicted).at(-1)
              assert.equal(change, tx.bytes, "generated something other than the live edit")
              process.generated.push(tx)
            }
            assert.ok(!history.some(t => t.bytes === change), "delivered a change twice")
            history = [...history, tx]
          }
        } else if (op === "edit") {
          assert.equal(fields.do.length, 1)
          const [edit] = fields.do
          if (role !== "candidate") assertReferenceCan(edit, listCounterCut(history).observation)
          before = history
          history = listCounterEdit(before, process.actor, aim({ ...process, at, history }, edit) ?? edit)
          process.edits.push(edit)
        } else if (op === "inspect") {
          reply = listCounterCut(history).observation
          process.reads.push(reply)
        } else if (op === "changes") {
          if (fields.since.length) {
            assert.deepEqual(fields.since, listCounterCut(before).observation.heads)
            op = "delta"
            delete fields.since
            const delta = history.slice(before.length)
            assert.ok(!delta.some(tx => inbox.has(tx.bytes)), "authored a scheduled change")
            process.authored.push(delta)
            reply = delta.map(bytes)
          } else reply = history.map(bytes)
        } else if (op === "save") {
          reply = document(history)
        } else assert.equal(op, "reset")
        process.trace.push([op, fields])
        counts[op] = (counts[op] ?? 0) + 1
        reply = inject({ ...process, at, op, call: `${op} ${counts[op]}`, reply, history, before, v, saved }) ?? reply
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
  const peers = { candidate: "candidate", rust: "rust", profile: "list-counter-documents" }
  const result = await listCounterDocumentRoute(peers, v, order, writer, reader, session)
  return { left, right, late, processes, saved, result }
}

const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.order} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], r.error)
const onCandidate = f => (p, edit) => p.role === "candidate" ? f(p, edit) : undefined
const check = [["inspect", {}], ["changes", { since: [] }]]
const apply = txs => [...txs.length ? [["apply", { data: txs.map(bytes) }]] : [], ...check]
const load = actor => [["load", { actor }], ...check]
const author = (...edits) => edits.filter(Boolean).flatMap(e => [["edit", { do: [e] }], ["delta", {}], ...check])
const save = [["save", {}]]

test("six files carry both branch orders, a late edit and resumed authors through seven processes", async () => {
  for (const v of vectors) for (const order of orders) {
    const routes = {}
    for (const writer of writers) {
      const route = routes[writer] = await run(v, order, writer)
      passed(route)
      const { left, right, late, processes, saved, result: r } = route
      const reader = writer === "rust" ? "candidate" : "rust"
      assert.deepEqual([r.id, r.order, r.writer, r.reader], [v.id, order, writer, reader])
      assert.deepEqual(processes.map(p => p.role), [writer, reader, writer, reader, writer, reader, writer])
      const [first, second] = order === "forward" ? [left, right] : [right, left]
      const received = at => processes[at].generated
      const own = { next: writer === "candidate", fresh: reader === "candidate" || !v.generateFresh }
      assert.deepEqual(processes.map(p => p.trace), [
        [["create", { actor: "ff" }], ...apply([...v.base, ...first]), ...save],
        [...load("ff"), ...second.flatMap(t => apply([t])), ...save],
        [...load("bb"), ...own.next ? author(v.next) : apply(received(2)), ...save],
        [...load("bb"), ...author(v.follow, v.then), ...save],
        [...load(v.rightActor), ...apply(late), ...author(v.last), ...save],
        [...load("bc"), ...own.fresh ? author(v.fresh) : apply(received(5)), ...author(v.final), ...save],
        load("ff"),
      ].map(steps => [["reset", {}], ...steps]), `${v.id} ${order} ${writer}`)
      assert.deepEqual(Object.entries(r.saves), files.map((key, i) => [key, saved[i]]))

      // The late edit knows its own branch alone, whoever delivers it.
      assert.equal(late.length, 1)
      assert.deepEqual(late[0].deps, listCounterCut([...v.base, ...right]).observation.heads)
      // Report only edits that a process authored, never generated ones.
      const credits = [
        ...own.next ? ["next"] : [], ...v.follow ? ["follow"] : [], ...v.then ? ["then"] : [],
        "last", ...own.fresh ? ["fresh"] : [], ...v.final ? ["final"] : [],
      ]
      const deltas = processes.flatMap(p => p.authored)
      assert.deepEqual(["next", "follow", "then", "last", "fresh", "final"].filter(key => Object.hasOwn(r, key)), credits)
      assert.deepEqual(credits.map(key => r[key]), deltas.map(txs => txs.map(bytes)))
    }
    // What a reference receives is what the candidate authored live, in the
    // other role, at the same cut. Both roles write equivalent files.
    const { candidate, rust } = routes
    assert.deepEqual(rust.processes[2].generated.map(bytes), candidate.result.next)
    if (v.generateFresh) assert.deepEqual(candidate.processes[5].generated.map(bytes), rust.result.fresh)
    assert.deepEqual(rust.saved, candidate.saved)
  }
})

test("added vectors keep every shared edit in order and split each pair around a file", () => {
  const shared = listCounterVectors(42)
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const [i, { next, fresh, ...rest }] of shared.entries()) {
    const { next: first, follow, then, fresh: start, final, ...others } = vectors[i]
    assert.deepEqual(others, rest)
    assert.deepEqual([first, follow, then].filter(Boolean), next)
    assert.deepEqual([start, final].filter(Boolean), fresh)
  }
  assert.deepEqual(vectors.slice(shared.length).map(v => v.id), ["vanished-anchor", "restored", "many-links", "bare", "siblings"])
  assert.deepEqual(vectors.filter(v => v.then).map(v => v.id), ["typed-insert"])
  assert.deepEqual(vectors.filter(v => v.generateFresh).map(v => v.id), ["hidden-counter"])
})

// Worked by hand from the edits, without the model: the prefix in each order,
// joined, next, continued, merged, last and finished.
const t = true, f = false, n = null, int = x => ({ int: String(x) })
for (const [name, ...expected] of [
  ["counted-once", [[0, n, 0], t, f, n], [[0, n, 0], t, f, n], [[0, n, 0], t, f, n], [[1, 1], t, f, n], [[1, 1], t, n], [[1, 1], t, t], [[1, 1], f, t, t], [[1, 1], t, t]],
  ["zero-once", [[3, int(3), 3], f], [t, [3, int(3), 3], f], [[3, int(3), 3], f], [[3, 3], f], [[3, 3], t], [t], [n], [int(5)]],
  ["hidden-counter", [4, f], [t, n, f], [[4, n], f], [6, f], [6, t], [[6, f], t], [[6, f], t, n], [-1, n]],
  ["partial-late", [1, t], [f, 10, t], [f, [1, 10], t], [f, [6, 15], t], [f, [6, 15], t], [f, [6, 17], t], [f, 6, t], [f, 6, n, t]],
  ["deleted-late", [t], [8, t], [t], [f], [f], [f], [1, f], [2, f]],
  ["replaced-late", [0, t], [8, t], [0, t], [0, n, t], [0, n, t], [0, n, t], [0, n, t], [1, n, t]],
  ["emptied-slot", [[0, n], t], [[0, n], t], [[0, n], t], [0, t], [0, f, t], [f, t], [n, t], [n, 1, t]],
  ["shifted-sum", [71, t], [n, -58, t], [n, 6, t], [n, 6, t], [n, 6, t], [n, -58, t], [n, int(-58), t], [n, -58, n, t]],
  ["plain-lowest", [[n, 2, 2], t], [t, [n, 2, 2], t], [[n, 2, 2], t], [[2, 2], t], [[2, 2], n], [[5, 5], n], [5, n], [0]],
  ["wide-total", [2147483648, f], [4294967294, f], [4294967295, f], [2147483647, f], [2147483647, f], [-1, f], [-2147483649, f], [-2147483648, f]],
  ["typed-insert", [f], [f], [f], [int(-1), f], [0, f], [0, t], [0, t], [int(0), t]],
  ["vanished-anchor", [t, t, t, n], [t, t, 4, n], [t, t, n], [t, t, 4], [t, t, 4], [t, t, 7, 4], [t, t, 8, 4], [t, t, 8, 6]],
  ["restored", [t, t, n], [t, t, 15, n], [t, t, n], [t, t, 4], [t, t, 4], [t, t, 3, 4], [t, t, 4, 4], [t, t, 4, 6]],
  ["many-links", [0], [-2], [-2], [0], [0], [-1], [0], []],
  ["bare", [], [-65], [-65], [-1], [-1], [], [63], [-1]],
  ["siblings", [64, 63], [-1, 127], [-1, 64, 62], [-1, 64, 63], [-1, 64, 63], [1, 64, 63], [1, 64, 63], [64, 63]],
]) test(`hand-worked files: ${name}`, async () => {
  const [forward, reverse, joined, next, continued, merged, last, finished] = expected
  for (const [order, prefix] of [["forward", forward], ["reverse", reverse]]) for (const writer of writers) {
    const route = await run(find(name), order, writer)
    passed(route)
    const reads = route.processes.map(p => p.reads.map(r => items(r, keyOf(find(name)))))
    assert.deepEqual(reads.map(all => all.at(-1)), [prefix, joined, next, continued, last, finished, finished], `${order} ${writer}`)
    // A loaded file shows what the process before it showed last.
    assert.deepEqual(reads.slice(1).map(all => all[0]), reads.slice(0, -1).map(all => all.at(-1)))
    assert.deepEqual(reads[4], [continued, merged, last])
  }
})

test("seeded files are plain running sums", async () => {
  for (let seed = 0; seed < 8; seed++) {
    const v = listCounterDocumentVectors(seed).find(v => v.id === `seeded-${seed}`)
    const by = ([action, path, value], i) => {
      assert.deepEqual([action, path], ["inc", [keyOf(v), i]])
      return Number(value)
    }
    const start = Number(v.base[1].value.counter), left = by(v.left[0], 0), right = by(v.right[1], 1)
    const b = Number(v.right[0][2].counter), a = start + left + right, next = a + by(v.next, 1)
    const late = b + by(v.late, 0), last = next + by(v.last, 1), end = [late + by(v.fresh, 0), f, last, t]
    for (const [order, prefix] of [["forward", [start + left, t]], ["reverse", [b, start + right, t]]]) for (const writer of writers) {
      const route = await run(v, order, writer)
      passed(route)
      assert.deepEqual(route.processes.map(p => items(p.reads.at(-1), keyOf(v))),
        [prefix, [b, a, t], [b, next, t], [b, next, t], [late, last, t], end, end])
    }
  }
})

const columns = async (name, order) => {
  const route = await run(find(name), order, "candidate")
  passed(route)
  return route.saved.map(hex => {
    const { broken, chunks: [doc] } = inspectFile(Buffer.from(hex, "hex"))
    assert.deepEqual([...broken], [])
    return doc
  })
}

test("raw values follow the slots, larger siblings first, then operation IDs", async () => {
  const raw = (await columns("siblings", "forward")).map(doc => Buffer.from(doc.columns.get(0x57)).toString("hex"))
  // 64 | 128, -65. Then -1 | 64 | 128, 127, -65, -128: 8@0100 is before 8@bb.
  assert.equal(raw[0], "c000" + "8001" + "bf7f")
  assert.equal(raw[1], "7f" + "c000" + "8001" + "ff00" + "bf7f" + "807f")
  // The late 2 and a zero follow -1. The delete adds no value.
  assert.equal(raw[4], "7f" + "02" + "00" + "c000" + "8001" + "ff00" + "bf7f" + "807f" + "01")
  assert.equal(raw[5], raw[4])
  // A bare list has no value column at all.
  const [bare] = await columns("bare", "forward")
  assert.deepEqual([bare.columns.rows, bare.columns.specs.includes(0x57)], [1, false])
})

test("one item keeps 61 increments and a delete as successors in a 64-change file", async () => {
  const doc = (await columns("many-links", "forward")).at(-1)
  assert.equal(doc.changes.rows, 64)
  assert.deepEqual(doc.columns.get(0x80), [0, 62, ...Array(61).fill(0)])
  // Every increment names the insertion, which itself follows the head.
  assert.deepEqual(doc.columns.get(0x13), [null, 0, ...Array(61).fill(2)])
})

// The live count that automerge#1847 describes: a local increment that removes
// a plain value above one counter and below another counts the item twice, until
// a reload. The pinned Rust build repeats the item within the old length.
// JavaScript keeps its state right and repeats only the conflict.
function countedTwice({ actor, edits, history }) {
  const edit = edits.findLast(([action]) => action === "inc")
  const tx = history.findLast(tx => tx.actor === actor && inc(tx))
  if (!edit || !tx) return
  const counters = tx.pred.map(ref => Boolean(history.find(x => id(x) === ref).value?.counter))
  if (/10+1/.test(counters.map(Number).join(""))) return edit[1][1]
}
function repeated(reply, at, withState) {
  const [[key, { list }]] = Object.entries(reply.state)
  const conflicts = { ...reply.conflicts, [pointer(key, at + 1)]: reply.conflicts[pointer(key, at)] }
  const state = withState ? { [key]: { list: list.toSpliced(at, 0, list[at]).slice(0, list.length) } } : reply.state
  return { ...reply, state, conflicts }
}
const early = ([action, [key, i], ...rest]) => [action, [key, i - 1], ...rest]

for (const v of vectors.filter(v => v.twin)) {
  const [key, item] = v.next[1]
  const joined = branch(v, "bb", v.left), next = listCounterEdit(joined, "bb", v.next)
  const follow = edit => listCounterEdit(next, "bb", edit).slice(next.length).map(bytes)

  test(`the live pair straddles a file: ${v.id}`, async () => {
    const values = items(listCounterCut(joined).observation, key)[item]
    assert.deepEqual(values.map(x => typeof x === "number"), [true, false, true])
    assert.ok(v.follow[1][1] > item)
    assert.notDeepEqual(follow(early(v.follow)), follow(v.follow))
    for (const writer of writers) {
      const { processes } = await run(v, "forward", writer)
      assert.deepEqual(processes[2].edits, writer === "candidate" ? [v.next] : [])
      assert.deepEqual([processes[3].actor, processes[3].edits], ["bb", [v.follow]])
    }
  })

  for (const [surface, withState, difference] of [
    ["state", true, `$/state/${escape(key)}/list/${item + 1}`],
    ["conflict", false, `$/conflicts/${escape(pointer(key, item + 1))}`],
  ]) {
    test(`an item counted twice in its live ${surface} fails only its author: ${v.id}`, async () => {
      let misread = 0
      const inject = onCandidate(p => {
        const at = p.op === "inspect" ? countedTwice(p) : undefined
        if (at === undefined) return
        misread++
        return repeated(p.reply, at, withState)
      })
      for (const order of orders) {
        const route = await run(v, order, "candidate", { inject })
        failedAt(route, "candidate:next:next:inspect")
        assert.ok(route.result.error.startsWith("difference at " + difference), route.result.error)
        // The increment itself was right, and no file holds it.
        assert.deepEqual(route.result.next, next.slice(joined.length).map(bytes))
        assert.deepEqual(Object.keys(route.result.saves), ["prefix", "joined"])
        assert.equal(route.processes.length, 3)
        // The same candidate is right when the increment arrives in a file.
        misread = 0
        passed(await run(v, order, "rust", { inject }))
        assert.equal(misread, 0)
      }
    })

    test(`an item counted twice in its ${surface} after a reload fails the reader: ${v.id}`, async () => {
      const inject = p => p.at === 3 && p.call === "inspect 1" ? repeated(p.reply, item, withState) : undefined
      for (const order of orders) {
        const route = await run(v, order, "rust", { inject })
        failedAt(route, "candidate:continue:next:inspect")
        assert.ok(route.result.error.startsWith("difference at " + difference), route.result.error)
        assert.deepEqual(route.processes[3].edits, [])
      }
    })
  }

  test(`a wrong target after a reload fails without any misread: ${v.id}`, async () => {
    const aim = onCandidate((p, edit) => p.at === 3 ? early(edit) : undefined)
    const route = await run(v, "forward", "rust", { aim })
    failedAt(route, "candidate:continue:follow:delta")
    assert.match(route.result.error, /\$\/delta\/0/)
    assert.deepEqual(route.result.follow, follow(early(v.follow)))
    assert.deepEqual(Object.keys(route.result.saves), ["prefix", "joined", "next"])
  })

  // A limit, not a guarantee. Only list-counter-changes makes the following
  // edit in the process that authored the increment.
  test(`a live index error that no read shows is left to the change checkpoint: ${v.id}`, async () => {
    const aim = onCandidate((p, edit) => {
      const at = countedTwice(p)
      return at !== undefined && edit[1][1] > at ? early(edit) : undefined
    })
    for (const order of orders) for (const writer of writers) passed(await run(v, order, writer, { aim }))
  })
}

// Read the same changes with different semantics. Heads, graph and exports stay
// right, so only the values can expose the fault.
const misread = change => p => {
  const { state, conflicts } = listCounterCut(p.history.map(tx => ({ ...tx, ...change(tx, p) }))).observation
  return { ...p.reply, state, conflicts }
}
const keepPlain = misread((tx, p) => inc(tx) && {
  pred: tx.pred.filter(x => p.history.some(target => id(target) === x && target.value?.counter)),
})
const skip = actor => misread(tx => inc(tx) && tx.actor === actor && { delta: "0" })
const undelete = misread(tx => tx.action === "del" && { pred: [] })
const mapCounters = change => p => JSON.parse(JSON.stringify(p.reply), (_, x) => x?.counter ? change(x.counter) : x)
const reorder = (...at) => p => {
  const [[key, { list }]] = Object.entries(p.reply.state)
  return { ...p.reply, state: { [key]: { list: at.map(i => list[i]) } } }
}
const noConflict = p => ({ ...p.reply, conflicts: {} })
const stale = p => p.saved.at(-1)
const shorter = p => p.reply.slice(0, -1)
const nothing = () => []
const invented = () => ["00"]
// Files whose history is right but whose rows are not. A reader that trusts
// them could show the right list.
const rewrite = change => p => document(p.history, rows => rows.map(tx => ({ ...tx, ...change(tx, p) })))
const folded = p => document(p.history, rows => rows.filter(tx => !inc(tx)).map(tx => {
  const sum = tx.links.filter(inc).reduce((total, s) => total + Number(s.delta), Number(tx.value?.counter))
  return { ...tx, ...(tx.value?.counter && { value: { counter: String(sum) } }), links: tx.links.filter(s => !inc(s)) }
}))
const unlinked = rewrite(tx => ({ links: tx.links.filter(s => !inc(s)) }))
const undeleted = rewrite(tx => ({ links: tx.links.filter(s => s.action !== "del") }))
const retyped = rewrite(tx => tx.value?.counter && { value: { int: tx.value.counter } })
const misplaced = rewrite((tx, p) => inc(tx) && { elem: tx.pred.findLast(x => p.history.find(s => id(s) === x).action === "put") ?? tx.elem })
const dropped = p => document(p.history, rows => rows.filter(tx => !tx.links.some(s => s.action === "del")))
const byId = p => document(p.history, ([list, ...rows]) => [list, ...rows.sort((a, b) => a.start - b.start || (a.actor < b.actor ? -1 : 1))])
const compressed = p => document(p.history, undefined, all => all.map(([spec, data]) => spec === 0x57 ? [spec | DEFLATE, deflateRawSync(data)] : [spec, data]))

// A process index fixes the roles: the writer opens the even ones.
const faults = [
  ["a total saved as if it were inserted", "shifted-sum", "forward", 0, "save 1", folded, "prefix:witness"],
  ["an increment that its counter does not name", "shifted-sum", "forward", 0, "save 1", unlinked, "prefix:witness"],
  ["an increment stored at the put instead of its slot", "partial-late", "forward", 0, "save 1", misplaced, "prefix:witness"],
  ["a deleted item without its row", "hidden-counter", "forward", 0, "save 1", dropped, "prefix:witness"],
  ["rows in the order of their IDs", "siblings", "forward", 0, "save 1", byId, "prefix:witness"],
  ["a compressed column, which this profile does not cover", "shifted-sum", "forward", 0, "save 1", compressed, "prefix:witness"],
  ["an oversized save", "bare", "forward", 0, "save 1", () => "00".repeat(4097), "prefix:save"],

  ["an empty list lost on load", "bare", "forward", 1, "inspect 1", p => ({ ...p.reply, state: {}, objects: {} }), "prefix:inspect"],
  ["only the inserted value read from a file", "siblings", "forward", 1, "inspect 1", skip("bb"), "prefix:inspect"],
  ["an increment taken for an assignment after loading", "siblings", "forward", 1, "inspect 3",
    misread(tx => inc(tx) && tx.actor === "0100" && { action: "put", value: { counter: tx.delta } }), "delivery-1:inspect"],
  ["equal heads inserted in the wrong order", "siblings", "forward", 1, "inspect 4", reorder(1, 0, 2), "delivery-2:inspect"],
  ["an increment that revives a deleted item", "deleted-late", "forward", 1, "inspect 2", undelete, "delivery-0:inspect"],
  ["a delivery held back until its branch is complete", "siblings", "forward", 1, "changes 2", shorter, "delivery-0:changes"],
  // The stale file shows the same total and lacks only a zero increment.
  ["a visually identical stale join", "many-links", "reverse", 1, "save 1", stale, "joined:witness"],

  ["equal counters merged on load", "counted-once", "forward", 2, "inspect 1", noConflict, "joined:inspect"],
  ["dependencies after their dependents", "siblings", "forward", 2, "changes 1", p => p.reply.toReversed(), "joined:changes"],
  ["a zero increment without a change", "zero-once", "forward", 2, "delta 1", nothing, "next:delta"],
  ["a change invented by a repeat put of the total", "shifted-sum", "forward", 2, "delta 1", invented, "next:delta"],
  ["a plain winner left by a live increment", "hidden-counter", "forward", 2, "inspect 2", keepPlain, "next:inspect"],
  ["an edit missing from its own save", "emptied-slot", "forward", 2, "save 1", stale, "next:witness"],

  ["a loaded increment that kept a plain value", "counted-once", "forward", 3, "inspect 1", keepPlain, "next:inspect"],
  ["an item that moved after the follow-up", "zero-once", "forward", 3, "inspect 2", reorder(1, 0), "follow:inspect"],
  ["a third edit without a change", "typed-insert", "forward", 3, "delta 2", nothing, "then:delta"],
  ["an increment taken for an integer", "typed-insert", "forward", 3, "inspect 3", mapCounters(x => ({ int: x })), "then:inspect"],
  ["a follow-up missing from its own save", "typed-insert", "reverse", 3, "save 1", stale, "continued:witness"],
  ["an empty slot dropped from an unchanged file", "restored", "forward", 3, "save 1", dropped, "continued:witness"],
  ["an unchanged file that lost its increments", "partial-late", "forward", 3, "save 1", folded, "continued:witness"],

  ["an item emptied by a late edit still shown", "emptied-slot", "forward", 4, "inspect 2", undelete, "merged:inspect"],
  ["a late child of an empty slot after its older sibling", "vanished-anchor", "forward", 4, "inspect 2", reorder(0, 1, 3, 2), "merged:inspect"],
  ["a restored slot after its own children", "restored", "forward", 4, "inspect 2", reorder(0, 1, 3, 2), "merged:inspect"],
  ["a late increment added to the replacement", "replaced-late", "forward", 4, "inspect 2",
    misread(tx => inc(tx) && tx.seq === 2 && { pred: ["4@bb"] }), "merged:inspect"],
  ["a late increment added to an unseen counter", "partial-late", "reverse", 4, "inspect 2",
    misread(tx => inc(tx) && tx.actor === "bb00" && { pred: ["4@bb", ...tx.pred] }), "merged:inspect"],
  ["a late edit missing from the export", "deleted-late", "forward", 4, "changes 2", shorter, "merged:changes"],
  ["an edit authored without the late change", "shifted-sum", "forward", 4, "delta 1", ({ before, v }) =>
    [listCounterEdit(before.slice(0, -1), v.rightActor, v.last).at(-1).bytes], "last:delta"],
  ["a save from before the late change", "wide-total", "reverse", 4, "save 1", stale, "last:witness"],

  ["a clamped total", "wide-total", "forward", 5, "inspect 1", mapCounters(x => ({ counter: String(Math.max(Number(x), -2147483648)) })), "last:inspect"],
  ["a total wrapped to 32 bits", "wide-total", "reverse", 5, "inspect 1", mapCounters(x => ({ counter: String(x | 0) })), "last:inspect"],
  ["an increment that hides the revealed counter", "hidden-counter", "forward", 5, "inspect 2", keepPlain, "fresh:inspect"],
  ["a new author's second edit without a change", "emptied-slot", "forward", 5, "delta 2", nothing, "final:delta"],
  ["a neighbor deleted instead", "plain-lowest", "forward", 5, "inspect 3",
    p => ({ ...p.reply, state: { "a/~": { list: [{ null: null }] } } }), "final:inspect"],
  ["a delete missing after many increments", "many-links", "forward", 5, "save 1", undeleted, "finished:witness"],
  ["counters saved as integers", "bare", "reverse", 5, "save 1", retyped, "finished:witness"],

  ["a deleted item in the final file", "many-links", "forward", 6, "inspect 1", undelete, "finished:inspect"],
  ["a final counter read as an integer", "bare", "forward", 6, "inspect 1", mapCounters(x => ({ int: x })), "finished:inspect"],
  ["changed bytes from the final load", "siblings", "forward", 6, "changes 1", p => [...shorter(p), p.reply.at(-1) + "00"], "finished:changes"],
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
  failedAt({ result }, `candidate:${labels[at]}:${stage}`)
  // A rejected reply or file never reaches another process.
  assert.equal(processes.length, at + 1)
  // The evidence is the file that the peer returned, unless it was oversized.
  assert.deepEqual(Object.values(result.saves), stage.endsWith(":save") ? saved.slice(0, -1) : saved)
})

test("a fault in any process is blamed on its own role", async () => {
  assert.deepEqual([...new Set(faults.map(f => f[3]))], labels.map((_, at) => at))
  const first = ["prefix", "prefix", "joined", "next", "continued", "last", "finished"]
  for (const writer of writers) for (const [at, label] of labels.entries()) {
    const route = await run(find("counted-once"), "forward", writer,
      { inject: p => p.at === at && p.call === "changes 1" ? shorter(p) : undefined })
    const role = (at % 2 === 0) === (writer === "candidate") ? "candidate" : "rust"
    assert.equal(route.processes[at].role, role)
    failedAt(route, `${role}:${label}:${first[at]}:changes`)
    assert.equal(route.processes.length, at + 1)
  }
})

test("a reference must agree with a generated edit before the candidate loads it", async () => {
  for (const [writer, at, key] of [["rust", 2, "next"], ["candidate", 5, "fresh"]]) {
    const route = await run(find("hidden-counter"), "forward", writer,
      { inject: p => p.at === at && p.call === "inspect 2" ? keepPlain(p) : undefined })
    failedAt(route, `rust:${key}:${key}:inspect`)
    assert.equal(route.processes.length, at + 1)
    assert.ok(!Object.hasOwn(route.result, key))
  }
})

test("only one change of bounded size is kept as an authored delta", async () => {
  const limit = "0".repeat(8192)
  for (const [reply, kept] of [[[], []], [["00", "00"], null], [[limit + "00"], null], [[limit], [limit]]]) {
    const route = await run(find("counted-once"), "forward", "candidate",
      { inject: p => p.at === 2 && p.call === "delta 1" ? reply : undefined })
    failedAt(route, "candidate:next:next:delta")
    assert.deepEqual(route.result.next, kept)
  }
})

test("a refused edit, delivery, load or save fails, and a broken peer does not", async () => {
  for (const [at, call, stage] of [
    [0, "create 1", "create"], [1, "apply 1", "apply"], [2, "load 1", "load"], [2, "edit 1", "edit"], [3, "edit 1", "edit"],
    [3, "save 1", "continued:save"], [4, "apply 1", "apply"], [5, "edit 2", "edit"], [6, "load 1", "load"],
  ]) for (const status of ["failed", "infrastructure-error"]) {
    const route = await run(find("hidden-counter"), "forward", at % 2 ? "rust" : "candidate", { inject: p => {
      if (p.at === at && p.call === call) throw Object.assign(Error("request rejected"), { status })
    } })
    failedAt(route, `candidate:${labels[at]}:${stage}`, status)
    assert.equal(route.processes.length, at + 1)
  }
})

const without = all => all.map(c => all.filter(x => x !== c))

test("each session must offer the profile that was scheduled", async () => {
  const v = find("counted-once")
  for (const candidate of [[], core, ...without(narrow)]) failedAt(await run(v, "forward", "candidate", { offers: { candidate } }), "candidate:prepare:hello")
  for (const rust of [narrow, ...without(core)]) failedAt(await run(v, "forward", "candidate", { offers: { rust } }), "rust:join:hello")
  for (const caps of without(core)) passed(await run(v, "forward", "candidate", { offers: { candidate: [...caps, ...narrow] } }))
})

test("neither list counter changes alone nor other document profiles opt in", async () => {
  const others = ["root-list-null-bool@1", "root-list-documents@1", "root-counters@1", "root-counter-documents@1",
    "register-document-root-bool@1", "nested-map-documents@1"]
  for (const capabilities of [[], others, ...narrow.map(c => [...others, c]), ...without(core)]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const report = await listCounterDocuments("control", { version: "1", command }, 42)
    assert.equal(report.status, "unsupported", report.error)
    assert.deepEqual(report.results, [])
    assert.ok(!Object.hasOwn(report, "passed"))
  }
})

test("delayed child names the emptied slot; numeric-order control straddles 9 and 10", () => {
  const branch = v => v.right.reduce((h, op) => listCounterEdit(h, v.rightActor, op), v.base)
  const v = find("vanished-anchor"), right = branch(v)
  assert.equal(listCounterEdit(right, v.rightActor, v.late).at(-1).elem, "3@aa")
  const s = find("siblings"), suffix = branch(s).slice(s.base.length)
  assert.deepEqual(suffix.map(id), ["8@0100", "9@0100", "10@0100"])
  assert.deepEqual(suffix.slice(0, 2).map(tx => tx.elem), ["7@aa", "7@aa"])
})
