import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { changeBody } from "../runner/format.js"
import { markedInputs, markSpliceRoute, markSplices } from "../runner/mark-splices.js"

const core = ["core@1", "text@1", "marks@1", "spans@1", "changes@1", "conflicts@1"]
const narrow = ["root-text-mark-read@1", "root-text-mark-splices@1"]
const offered = { core, "mark-splices": narrow }
const writers = ["candidate", "rust"], profiles = Object.keys(offered)
const clone = value => JSON.parse(JSON.stringify(value))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const bytes = tx => tx.bytes

// Framing and compression written here, not taken from the runner.
function leb(n) {
  const out = []
  for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128)
  return Buffer.from([...out, n])
}
const digest = (type, data) => createHash("sha256").update(Buffer.concat([Buffer.from([type]), leb(data.length), data])).digest()
const sum = (type, data) => digest(type, data).subarray(0, 4)
const frame = (type, data, checksum) =>
  Buffer.concat([Buffer.from("856f4a83", "hex"), checksum, Buffer.from([type]), leb(data.length), data]).toString("hex")
const plain = body => frame(1, body, sum(1, body))
const packed = body => frame(2, deflateRawSync(body), sum(1, body))
const typeOf = hex => parseInt(hex.slice(16, 18), 16)
function expand(hex) {
  const all = Buffer.from(hex, "hex")
  let at = 9, n = 0, scale = 1
  for (; all[at] > 127; at++, scale *= 128) n += (all[at] - 128) * scale
  n += all[at++] * scale
  assert.equal(all.length, at + n)
  const body = typeOf(hex) === 2 ? inflateRawSync(all.subarray(at)) : all.subarray(at)
  assert.equal(hex.slice(8, 16), sum(1, body).toString("hex"))
  return body
}
const canonical = hex => plain(expand(hex))

// How a product exports one change. Empty stored blocks before the rest add five
// bytes each and change nothing, so that no two processes export the same bytes.
const never = hex => hex
const always = hex => packed(expand(hex))
const threshold = hex => hex.length > 512 ? always(hex) : hex
const empty = Buffer.from([0, 0, 0, 255, 255])
const padded = (body, n) => frame(2, Buffer.concat([...Array(n).fill(empty), deflateRawSync(body)]), sum(1, body))
const distinct = (hex, { at }) => padded(expand(hex), at + 1)

const counter = id => Number(id.split("@")[0]), actorOf = id => id.split("@")[1]
const byActor = (a, b) => Buffer.compare(Buffer.from(actorOf(a), "hex"), Buffer.from(actorOf(b), "hex"))
const order = (a, b) => counter(a.id) - counter(b.id) || byActor(a.id, b.id)
const maxOp = history => Math.max(0, ...history.map(tx => tx.start + tx.ops.length - 1))
const tips = history => {
  const named = new Set(history.flatMap(tx => tx.deps))
  return history.map(tx => tx.hash).filter(hash => !named.has(hash)).sort()
}
function past(history, heads) {
  const seen = new Set(heads), known = new Map(history.map(tx => [tx.hash, tx]))
  for (const hash of seen) for (const dep of known.get(hash).deps) seen.add(dep)
  return seen
}

// A change with its operations named outright.
function transaction({ actor, seq, start, deps, ops }) {
  const named = ops.flatMap(op => [op.object, op.elem, ...op.pred]).filter(id => id?.includes("@")).map(actorOf)
  const others = [...new Set(named)].filter(a => a !== actor).sort(), table = [actor, ...others]
  const ref = id => [table.indexOf(actorOf(id)), counter(id)]
  const scalar = v => {
    const raw = Buffer.from(v.str ?? "")
    return { meta: v.str !== undefined ? raw.length * 16 + 6 : v.bool === undefined ? 0 : v.bool ? 2 : 1, value: raw.toString("hex") }
  }
  const body = changeBody(ops.map(op => {
    if (op.action === "makeText") return { key: op.key, action: 4, meta: 0 }
    const row = { obj: ref(op.object), elem: op.elem === "_head" ? [null, 0] : ref(op.elem), links: op.pred.map(ref) }
    if (op.action === "del") return { ...row, action: 3, meta: 0 }
    if (op.action === "insert") return { ...row, insert: true, action: 1, ...scalar(op.value) }
    return { ...row, insert: true, action: 7, expand: op.expand, ...(op.action === "markBegin" ? { name: op.name, ...scalar(op.value) } : { meta: 0 }) }
  }), { actor, seq, start, deps, others })
  return { actor, seq, start, deps, ops, hash: digest(1, body).toString("hex"), bytes: plain(body) }
}
function append(history, actor, ops) {
  const start = maxOp(history) + 1, seq = history.filter(tx => tx.actor === actor).length + 1
  const named = ops.map((op, i) => ({ id: `${start + i}@${actor}`, pred: [], ...op }))
  return [...history, transaction({ actor, seq, start, deps: tips(history), ops: named })]
}

// Every slot of the text, by visiting the tree of insertions from the greatest
// ID down. Written apart from the runner's model. The heads name a history.
const trees = new Map()
function slotsOf(history) {
  const name = tips(history).join()
  if (!trees.has(name)) {
    const ops = history.flatMap(tx => tx.ops), gone = new Set(ops.filter(op => op.action === "del").flatMap(op => op.pred))
    const children = Map.groupBy(ops.filter(op => op.action !== "makeText" && op.action !== "del"), op => op.elem)
    const slots = [], open = []
    const visit = elem => open.push(...(children.get(elem) ?? []).sort(order))
    for (visit("_head"); open.length; visit(slots.at(-1).id)) slots.push(open.pop())
    trees.set(name, slots.map(op => ({ ...op, letter: op.action === "insert", shown: op.action === "insert" && !gone.has(op.id),
      mark: op.action === "insert" ? undefined : op.action === "markBegin" ? op.id : `${counter(op.id) - 1}@${actorOf(op.id)}` })))
  }
  return trees.get(name)
}

// The pinned gap as a condition on each slot: follow the last begin that expands
// or end that does not, unless it belongs to or lies in a mark that is passed
// over. That is one that expands at its begin and lies in the gap whole, but not
// if its begin lies in another that is passed over and ends first. Then its end
// counts by itself. Each fault is a plausible other choice.
function anchorAt(history, index, fault) {
  const slots = slotsOf(history), shown = slots.filter(slot => slot.shown), at = slot => slots.indexOf(slot)
  const from = index ? at(shown[index - 1]) + 1 : 0, to = index < shown.length ? at(shown[index]) : slots.length
  const gap = slots.slice(from, to), before = shown[index - 1]?.id ?? "_head"
  let edges = gap.filter(slot => !slot.letter)
  const begins = new Map(slots.filter(slot => slot.action === "markBegin").map(slot => [slot.id, slot]))
  if (fault === "removals have no edges") edges = edges.filter(({ mark }) => !same(begins.get(mark).value, { null: null }))
  if (fault === "marks that show nowhere have no edges") edges = edges.filter(({ mark }) => {
    const end = slots.findLastIndex(slot => slot.mark === mark)
    return slots.some((slot, i) => slot.shown && at(begins.get(mark)) < i && i < end)
  })
  if (fault === "the last edge of any kind") return edges.at(-1)?.id ?? before
  const whole = edges.flatMap((slot, i) => {
    const end = edges.findIndex((other, j) => j > i && other.mark === slot.mark)
    return slot.expand && end >= 0 && fault !== "marks over nothing are entered" ? [[i, end]] : []
  })
  const passes = ([from, to]) => fault === "crossed marks are both passed over" || !whole.some(other => other[0] < from && from < other[1] && other[1] < to && passes(other))
  const closed = whole.filter(passes)
  const expands = slot => fault === "no mark expands" ? false : fault === "every mark expands" ? true : slot.expand
  const stops = edges.filter((slot, i) => expands(slot) === (slot.action === "markBegin") && !closed.some(([a, b]) => a <= i && i <= b))
  if (fault === "the letter before") stops.length = 0
  const rest = fault === "the nearest letter, even if deleted" ? gap.findLast(slot => slot.letter)?.id ?? before : before
  return (fault === "the first edge" ? stops[0] : stops.at(-1))?.id ?? rest
}

function write(history, actor, [action, [key], index, count, text], fault) {
  assert.deepEqual([action, key], ["splice", history[0].ops[0].key])
  const object = history[0].ops[0].id, slots = slotsOf(history), shown = slots.filter(slot => slot.shown), start = maxOp(history) + 1
  assert.ok(index >= 0 && count >= 0 && index + count <= shown.length)
  const scalars = [...text], first = start + (fault === "deletions come first" ? count : 0), anchor = anchorAt(history, index, fault)
  const inserts = scalars.map((str, i) => ({ action: "insert", object, value: { str }, elem: i ? `${first + i - 1}@${actor}` : anchor }))
  if (fault === "a run is written from its end") for (const [i, op] of inserts.entries()) Object.assign(op, { elem: anchor, value: { str: scalars.at(-1 - i) } })
  const deletions = shown.slice(index, index + count).map(slot => {
    const twin = fault === "another equal letter is deleted" && count === 1 && [shown[index + 1], shown[index - 1]].find(other => other?.value.str === slot.value.str)
    return { action: "del", object, elem: (twin || slot).id, pred: [(twin || slot).id] }
  })
  const ops = fault === "deletions come first" ? [...deletions, ...inserts] : [...inserts, ...deletions]
  return ops.length ? append(history, actor, ops) : history
}

// What a history shows, by asking of each letter which marks lie around it. A
// fault leaves marks out for some letters.
function read(history, covers = () => true) {
  const [text] = history[0].ops, slots = slotsOf(history), place = new Map(slots.map(({ id }, i) => [id, i]))
  const marks = slots.filter(slot => slot.action === "markBegin").sort(order)
    .map(slot => [slot, place.get(slot.id), place.get(`${counter(slot.id) + 1}@${actorOf(slot.id)}`)])
  const ranges = [], runs = []
  let before, at = 0
  for (const [i, slot] of slots.entries()) {
    if (!slot.shown) continue
    const winners = new Map()
    for (const [mark, from, to] of marks) if (from < i && i < to && covers(slot, mark)) winners.set(mark.name, mark.value)
    const shown = Object.fromEntries([...winners].filter(([, value]) => !same(value, { null: null })).sort(([a], [b]) => a < b ? -1 : 1))
    for (const [name, value] of Object.entries(shown)) {
      const last = ranges.findLast(range => range.name === name)
      if (last?.end === at && same(last.value, value)) last.end++
      else ranges.push({ name, start: at, end: at + 1, value })
    }
    if (before && same(before, shown)) runs.at(-1).text += slot.value.str
    else runs.push({ text: slot.value.str, ...(Object.keys(shown).length && { marks: shown }) })
    before = shown
    at++
  }
  const pointer = "/" + text.key.replaceAll("~", "~0").replaceAll("/", "~1"), report = list => list.length ? { [pointer]: list } : {}
  return {
    state: { [text.key]: { text: runs.map(run => run.text).join("") } }, objects: { [pointer]: text.id }, conflicts: {}, heads: tips(history),
    graph: Object.fromEntries(history.map(tx => [tx.hash, tx.deps])), actors: Object.fromEntries(history.map(tx => [tx.hash, tx.actor])),
    marks: report(ranges), spans: report(runs),
  }
}
const visible = history => {
  const { state, marks, spans } = read(history)
  return { state, marks, spans }
}
// Plain text, and [text|names] for what is marked.
const spell = ({ spans }) => (Object.values(spans)[0] ?? []).map(({ text, marks }) => marks ? `[${text}|${Object.keys(marks)}]` : text).join("")

// Vectors worked by hand. Every operation of a base is given with its anchor, so
// that no writer here or in the runner chooses it. Letters are numbered from 2.
const yes = { bool: true }, none = { null: null }
function vector(id, key, text, marks, steps, actors = {}) {
  const object = "1@aa", splice = ([index, count, insert]) => ["splice", [key], index, count, insert]
  let base = append([], "aa", [{ action: "makeText", object: "_root", key },
    ...[...text].map((str, i) => ({ action: "insert", object, elem: i ? `${i + 1}@aa` : "_head", value: { str } }))])
  for (const [from, to, name, value, before, after] of marks) {
    base = append(base, "aa", [{ action: "markBegin", object, elem: from, name, value, expand: before }, { action: "markEnd", object, elem: to, expand: after }])
  }
  const { left, right, ...single } = steps
  return { id, ...actors, base, input: base.map(tx => threshold(tx.bytes)), left: left.map(splice), right: right.map(splice),
    ...Object.fromEntries(Object.entries(single).map(([label, edit]) => [label, splice(edit)])) }
}

// Around 💡 in order: link, bold and removal of n begin, then link, the removal
// and bold end. Only bold expands, and only at its end. Text typed there follows
// the removal's end, and following the link's instead would look the same.
const mixed = vector("mixed", "a~", "a💡b", [
  ["2@aa", "3@aa", "bold", yes, false, true], ["2@aa", "3@aa", "link", { str: "u" }, false, false], ["2@aa", "8@aa", "n", none, false, false],
], {
  left: [[2, 0, "L"], [1, 1, ""]], right: [[1, 1, ""], [1, 0, "e\u0301"]],
  next: [1, 2, "N"], late: [3, 0, "r"], last: [4, 1, "💡"], fresh: [5, 0, "!"],
})
// The creation and the mark are both compressed. Equal letters replace each
// other, next changes nothing, and the resumed writer empties the text.
const many = "é".repeat(130)
const long = vector("long", "\ufeffk", many + "💡y", [["_head", "131@aa", "b", { str: "é".repeat(128) }, true, false]], {
  left: [[130, 1, "é"], [131, 1, ""]], right: [[0, 1, "é"]], next: [0, 0, ""], late: [130, 1, "Z"], last: [131, 1, ""], fresh: [0, 131, ""],
}, { leftActor: "cc", rightActor: "bb00" })
// Two marks that share a gap, and hardly a letter that can be told from the next.
const edges = vector("edges", "t", "xx", [["_head", "2@aa", "m", yes, true, true], ["2@aa", "3@aa", "k", yes, true, false]], {
  left: [[1, 0, "x"], [0, 1, ""]], right: [[1, 0, "x"], [3, 0, "💡"]],
  next: [0, 2, "x"], late: [1, 1, ""], last: [1, 2, "x"], fresh: [2, 0, "é"],
})
// The mark p begins, then q, then p ends and q ends. With every letter gone, p is
// passed over together with the beginning of q. So text follows the end of q,
// though it would be just as plain in front of both.
const crossed = vector("crossed", "t", "abc", [["_head", "3@aa", "p", yes, true, false], ["2@aa", "4@aa", "q", yes, true, false]], {
  left: [[0, 3, ""], [0, 0, "x"]], right: [[1, 1, ""], [1, 0, "x"]],
  next: [0, 1, "x"], late: [0, 1, ""], last: [0, 1, "x"], fresh: [1, 1, "é"],
})
// Hardly anything happens, beside a mark over nothing that expands both ways. One
// no-op has two heads before it, and the resumed writer makes no change.
const quiet = vector("quiet", "t", "[]", [["2@aa", "4@aa", "m", yes, true, true]], {
  left: [[0, 0, ""], [0, 1, "("]], right: [[1, 0, ""], [1, 0, "x"]], next: [3, 0, ""], late: [0, 0, ""], last: [1, 0, ""], fresh: [1, 0, ""],
})
const own = [mixed, long, edges, crossed, quiet]
const scheduled = markedInputs(42), all = [...own, ...scheduled]
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]

// Each process's history at each step, derived here rather than taken from a route.
const plans = new Map()
function plan(v) {
  if (plans.has(v)) return plans.get(v)
  const [aa, bb] = actorsOf(v), merge = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
  const author = (label, from, actor, edits) => edits.reduce((steps, edit, i) => {
    const before = steps.at(-1)?.history ?? from
    return [...steps, { stage: `${label}:${i}`, edit, before, history: write(before, actor, edit) }]
  }, [])
  const receive = (stage, before, other) => ({ stage, before, history: merge(before, other) })
  const end = steps => [].concat(steps).at(-1).history
  const base = receive("base", [], v.base)
  const left = author("left", v.base, aa, v.left), right = author("right", v.base, bb, v.right)
  const joined = receive("joined", end(left), end(right)), next = author("next", end(joined), aa, [v.next])
  const late = author("late", end(right), bb, [v.late]), met = receive("joined", end(late), end(next))
  const last = author("last", end(met), bb, [v.last]), seenLate = receive("late", end(next), end(late)), seenLast = receive("last", end(seenLate), end(last))
  const fresh = author("fresh:fresh", end(last), aa, [v.fresh])
  plans.set(v, [
    [base, ...left, joined, ...next, seenLate, seenLast, receive("return", end(seenLast), end(fresh))],
    [base, ...right, ...late, met, ...last, receive("return", end(last), end(fresh))],
    [receive("fresh:base", [], end(last)), ...fresh],
  ])
  return plans.get(v)
}
// Every request of a process, by its name and count, with the stage it belongs to.
function requests(v, at) {
  const counts = {}, fresh = at === 2 ? "fresh:" : "", list = []
  const add = (name, stage, step = {}) => {
    counts[name] = (counts[name] ?? 0) + 1
    list.push({ ...step, at, call: `${name} ${counts[name]}`, stage })
  }
  add("reset", fresh + "reset")
  add("create", fresh + "create")
  for (const step of plan(v)[at]) {
    const { stage, edit, before, history } = step
    if (edit) {
      add("edit", stage + ":edit", step)
      add("delta", stage + ":delta", step)
    } else if (history.length > before.length) add("apply", stage.endsWith("base") ? fresh + "import" : stage + ":apply", step)
    add("inspect", stage + ":inspect", step)
    add("changes", stage + ":changes", step)
  }
  return list
}
const asked = v => [0, 1, 2].flatMap(at => requests(v, at))
const effective = ({ before, history }) => history.length > before.length
const exported = v => asked(v).filter(x => x.call.startsWith("changes") || x.call.startsWith("delta") && effective(x))
const handover = v => requests(v, 1).find(({ stage }) => stage === "last:0:changes").call

// Live synthetic processes, which share only what one exported and the route
// delivered. Each chooses its own anchors and reads its own history. Faults
// replace a reply (inject), the edit asked for (aim), the change made of it
// (author) or the report (show). The first wrong reply of the candidate is noted.
async function run(v, writer, { profile = "mark-splices", pack = threshold, rust = never, inject = () => {}, aim = () => {},
  author = () => {}, show = () => {}, offers = () => {}, wrap = x => x } = {}) {
  const processes = [], known = new Map(v.base.map(tx => [tx.bytes, tx]))
  const seen = {}
  async function session(role, visit) {
    const counts = {}, process = { role, at: processes.length, calls: [], reads: [], exports: {}, deliveries: [], typed: new Set() }
    processes.push(process)
    let history, before, wrong
    const capabilities = offers(role, process.at) ?? (role === "rust" ? core : offered[profile])
    await visit({ capabilities, call: async request => {
      const { op, doc, since, data } = request
      let reply = null, name = op
      assert.equal(doc, op === "reset" ? undefined : "a")
      if (op === "create") {
        assert.equal(history, undefined)
        history = []
        process.actor = request.actor
      } else if (op === "apply") {
        process.deliveries.push(data)
        for (const carrier of data) {
          const tx = known.get(canonical(carrier))
          assert.ok(tx && !history.includes(tx), "delivered an unknown change, or one twice")
          assert.ok(tx.deps.every(dep => history.some(({ hash }) => hash === dep)), "delivered a change before its dependency")
          history = [...history, tx]
        }
      } else if (op === "edit") {
        assert.equal(request.do.length, 1)
        before = history
        const [edit] = request.do, honest = write(history, process.actor, edit)
        history = (role === "candidate" && author(history, process, edit)) || write(history, process.actor, aim(process, edit) ?? edit)
        if (!same(history.map(bytes), honest.map(bytes))) wrong = { at: process.at, call: `delta ${(counts.delta ?? 0) + 1}`, alike: same(visible(history), visible(honest)) }
        for (const tx of history.slice(before.length)) {
          known.set(tx.bytes, tx)
          for (const { id } of tx.ops) process.typed.add(id)
        }
      } else if (op === "inspect") {
        const honest = read(history)
        process.reads.push(spell(honest))
        reply = (role === "candidate" && show(history, process)) || honest
        if (!same(reply, honest)) wrong = { at: process.at, call: `inspect ${(counts.inspect ?? 0) + 1}` }
      } else if (op === "changes") {
        const old = past(history, since)
        if (since.length) {
          assert.deepEqual(since, tips(before))
          name = "delta"
        }
        reply = history.filter(({ hash }) => !old.has(hash)).map(tx => (role === "rust" ? rust : pack)(tx.bytes, process))
      } else assert.equal(op, "reset")
      seen.wrong ??= wrong
      counts[name] = (counts[name] ?? 0) + 1
      const call = `${name} ${counts[name]}`
      reply = inject({ role, at: process.at, call, op, data, reply, history, before }) ?? clone(reply)
      if (op === "changes") process.exports[call] = reply
      process.calls.push([request, reply])
      return reply
    } })
  }
  const peers = { candidate: "candidate", rust: "rust", profile }
  const result = await markSpliceRoute(peers, v, "fork", writer, writer === "rust" ? "candidate" : "rust", wrap(session))
  return { processes, result, known, wrong: seen.wrong }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], `${r.id}: ${r.error}`)
// Which role writes, so that the candidate is the process at an index.
const writerFor = at => at === 1 ? "rust" : "candidate"
const on = (at, call, f) => p => p.at === at && p.call === call ? f(p) : undefined

test("the runner frames every long change of a marked base", () => {
  assert.ok(scheduled.length)
  assert.equal(new Set(scheduled.map(v => v.id)).size, scheduled.length)
  assert.deepEqual(markedInputs(42), scheduled)
  for (const v of scheduled) {
    assert.ok(v.base.length && v.left.length && v.right.length, v.id)
    assert.ok(v.base.some(tx => tx.ops[0].action === "markBegin"), v.id)
    assert.deepEqual(v.input.map(canonical), v.base.map(bytes), v.id)
    assert.deepEqual(v.input.map(typeOf), v.base.map(tx => tx.bytes.length > 512 ? 2 : 1), v.id)
    for (const edit of [...v.left, ...v.right, v.next, v.late, v.last, v.fresh]) assert.deepEqual([edit[0], edit.length], ["splice", 5], v.id)
  }
  assert.ok(scheduled.some(v => v.input.some(hex => typeOf(hex) === 2)))
})

// Worked by hand: what each process shows, and for every change the slot that
// each inserted letter follows and the letters deleted after that.
const cut = (...ids) => ids.map(id => "-" + id)
const letters = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}@aa`)
for (const [v, shown, changes] of [
  [mixed, [
    ["a[💡|bold,link]b", "a[💡|bold,link][L|bold]b", "a[L|bold]b", "a[e\u0301L|bold]b", "a[NL|bold]b", "a[NrL|bold]b", "a[NrL💡|bold]", "a[NrL💡!|bold]"],
    ["a[💡|bold,link]b", "ab", "a[e\u0301|bold]b", "a[e\u0301r|bold]b", "a[NrL|bold]b", "a[NrL💡|bold]", "a[NrL💡!|bold]"],
    ["a[NrL💡|bold]", "a[NrL💡!|bold]"],
  ], {
    left: [["10@aa L"], cut("3@aa")], right: [cut("3@aa"), ["10@aa e", "12@bc \u0301"]], next: [["10@aa N", ...cut("12@bc", "13@bc")]],
    late: [["13@bc r"]], last: [["11@bb 💡", ...cut("4@aa")]], fresh: [["17@bc !"]],
  }],
  [long, [
    [`[${many}|b]💡y`, `[${many}|b]éy`, `[${many}|b]é`, `[${many}|b]é`, `[${many}|b]é`, `[${many}|b]Zé`, `[${many}|b]Z`, ""],
    [`[${many}|b]💡y`, `[${many}|b]💡y`, `[${many}|b]Zy`, `[${many}|b]Zé`, `[${many}|b]Z`, ""],
    [`[${many}|b]Z`, ""],
  ], {
    left: [["135@aa é", ...cut("132@aa")], cut("133@aa")], right: [["134@aa é", ...cut("2@aa")]], next: [],
    late: [["135@aa Z", ...cut("132@aa")]], last: [cut("136@cc")], fresh: [cut("136@bb00", ...letters(3, 131), "138@bb00")],
  }],
  [edges, [
    ["[x|m][x|k]", "[x|m][x|k,m][x|k]", "[x|k,m][x|k]", "[xx|k,m][x|k]💡", "[x|k,m][x|k]💡", "[x|k,m][x|k]💡", "[xx|k,m]", "[xx|k,m]é"],
    ["[x|m][x|k]", "[x|m][x|k,m][x|k]", "[x|m][x|k,m][x|k]💡", "[x|m][x|k]💡", "[x|k,m][x|k]💡", "[xx|k,m]", "[xx|k,m]é"],
    ["[xx|k,m]", "[xx|k,m]é"],
  ], {
    left: [["6@aa x"], cut("2@aa")], right: [["6@aa x"], ["7@aa 💡"]], next: [["6@aa x", ...cut("8@bc", "8@bb")]],
    late: [cut("8@bc")], last: [["10@bb x", ...cut("3@aa", "9@bc")]], fresh: [["7@aa é"]],
  }],
  [crossed, [
    ["[a|p][b|p,q][c|q]", "", "x", "[x|q]x", "xx", "xx", "xx", "xé"],
    ["[a|p][b|p,q][c|q]", "[a|p][c|q]", "[a|p][xc|q]", "[xc|q]", "xx", "xx", "xé"],
    ["xx", "xé"],
  ], {
    left: [cut("2@aa", "3@aa", "4@aa"), ["8@aa x"]], right: [cut("3@aa"), ["6@aa x"]], next: [["_head x", ...cut("10@bc")]],
    late: [cut("2@aa")], last: [["_head x", ...cut("13@bb")]], fresh: [["8@aa é", ...cut("12@bb")]],
  }],
  [quiet, [
    ["[]", "[]", "(]", "(x]", "(x]", "(x]", "(x]", "(x]"], ["[]", "[]", "[x]", "[x]", "(x]", "(x]", "(x]"], ["(x]", "(x]"],
  ], { left: [["_head (", ...cut("2@aa")]], right: [["2@aa x"]], next: [], late: [], last: [], fresh: [] }],
]) test(`hand-worked marks and anchors: ${v.id}`, async () => {
  const spelled = tx => tx.ops.map(op => op.action === "del" ? "-" + op.elem : `${op.elem} ${op.value.str}`)
  for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile })
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads), shown)
    for (const [label, expected] of Object.entries(changes)) {
      assert.deepEqual(route.result[label].map(hex => spelled(route.known.get(canonical(hex)))), expected, label)
    }
  }
})

test("two live processes and a resumed writer follow the schedule in both roles and profiles", async () => {
  for (const v of all) for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile }), { processes, result: r } = route
    passed(route)
    const reader = writer === "rust" ? "candidate" : "rust", [a, b] = actorsOf(v)
    assert.deepEqual([r.id, r.writer, r.reader], [v.id, writer, reader])
    assert.deepEqual(processes.map(p => [p.role, p.actor]), [[writer, a], [reader, b], [writer, a]])
    const edits = [[...v.left, v.next], [...v.right, v.late, v.last], [v.fresh]]
    for (const [at, { calls }] of processes.entries()) {
      // Only splices are asked for, each alone, and even those without effect.
      assert.deepEqual(calls.filter(([q]) => q.op === "edit").map(([q]) => q.do), edits[at].map(edit => [edit]))
      assert.deepEqual(calls.map(([q]) => q.op === "changes" && q.since.length ? "delta" : q.op), requests(v, at).map(({ call }) => call.split(" ")[0]))
      assert.deepEqual(calls.filter(([q]) => q.since?.length).map(([q]) => q.since), plan(v)[at].filter(step => step.edit).map(step => tips(step.before)))
    }
  }
})

test("each delivery is exactly what was exported, and the resumed writer starts from the other replica's", async () => {
  for (const v of all) for (const writer of writers) for (const pack of [distinct, threshold, always, never]) {
    const route = await run(v, writer, { pack, rust: pack }), { processes: [a, b, c], result: r } = route
    passed(route)
    const deltas = (p, from, to) => Object.entries(p.exports).filter(([call]) => call.startsWith("delta")).slice(from, to).flatMap(([, list]) => list)
    const left = deltas(a, 0, v.left.length), next = deltas(a, v.left.length), fresh = deltas(c, 0)
    const right = deltas(b, 0, v.right.length), late = deltas(b, v.right.length, v.right.length + 1), last = deltas(b, v.right.length + 1)
    const full = b.exports[handover(v)], sent = (...batches) => batches.filter(batch => batch.length)
    assert.deepEqual(a.deliveries, sent(v.input, right, late, last, fresh))
    assert.deepEqual(b.deliveries, sent(v.input, [...left, ...next], fresh))
    assert.deepEqual(c.deliveries, [full])
    assert.equal(c.deliveries[0], r.handover)
    // The reader's order, in which late comes before what the writer did.
    assert.deepEqual(full.map(canonical), plan(v)[2][0].history.map(bytes))
    assert.deepEqual([r.left, r.right, r.next, r.late, r.last, r.fresh], [left, right, next, late, last, fresh])
    if (pack === distinct) {
      assert.ok([a, b, c].flatMap(p => Object.values(p.exports).flat()).every(hex => typeOf(hex) === 2))
      assert.equal(new Set([a, b, c].map(p => Object.values(p.exports).at(-1)[0])).size, 3)
      assert.notEqual(a.deliveries[0][0], full[0])
    }
  }
})

// A splice without effect leaves no trace: no change, no new head, no sequence.
test("no-ops leave both heads alone, and the next change has the next sequence number", async () => {
  const { before, history } = plan(quiet)[0].find(({ stage }) => stage === "next:0")
  assert.equal(tips(before).length, 2)
  assert.equal(before, history)
  for (const v of all) for (const writer of writers) {
    const { processes, result, known } = await run(v, writer), [a] = actorsOf(v)
    for (const [label, edits] of Object.entries({ left: v.left, right: v.right, next: [v.next], late: [v.late], last: [v.last], fresh: [v.fresh] })) {
      assert.equal(result[label].length, edits.filter(([, , , count, insert]) => count || insert).length, `${v.id} ${label}`)
    }
    for (const hex of result.fresh) {
      const tx = known.get(canonical(hex)), handed = result.handover.map(hex => known.get(canonical(hex)))
      assert.deepEqual([tx.actor, tx.seq, tx.start, tx.deps], [a, handed.filter(({ actor }) => actor === a).length + 1, maxOp(handed) + 1, tips(handed)])
    }
    // Nobody is asked to take in an empty batch.
    assert.ok(processes.flatMap(p => p.deliveries).every(data => data.length))
  }
  // long resumes after a no-op by the same actor, and quiet resumes to do nothing.
  const resumed = await run(long, "candidate")
  assert.equal(resumed.known.get(canonical(resumed.result.fresh[0])).seq, 3)
  assert.deepEqual((await run(quiet, "candidate")).result.fresh, [])
})

test("reject a no-op that leaves a trace", async () => {
  for (const [v, label] of [[long, "next:0"], [quiet, "left:0"], [quiet, "right:0"], [quiet, "next:0"], [quiet, "late:0"], [quiet, "last:0"], [quiet, "fresh:fresh:0"]]) {
    const named = name => asked(v).find(({ stage }) => stage === `${label}:${name}`), { at, call, before, history } = named("delta")
    assert.equal(before, history)
    const actor = actorsOf(v)[at === 1 ? 1 : 0], more = append(history, actor, []), stray = more.at(-1).bytes, old = v.base.at(-1).bytes
    for (const wrong of [stray, always(stray), old, always(old)]) {
      const route = await run(v, writerFor(at), { inject: on(at, call, () => [wrong]) })
      failedAt(route, `candidate:${label}:delta`)
      assert.match(route.result.error, /^difference at \$\/delta/)
    }
    // The delta is empty as it should be, but the document has changed.
    const seen = named("inspect"), full = named("changes")
    failedAt(await run(v, writerFor(at), { inject: on(at, seen.call, () => read(more)) }), `candidate:${label}:inspect`)
    failedAt(await run(v, writerFor(at), { inject: on(at, full.call, p => [...p.reply, stray]) }), `candidate:${label}:changes`)
  }
})

// A writer with one wrong rule fails at its first wrong change, whichever process
// makes it. Those marked true are also made where the text looks right.
const wrongWriters = {
  "the letter before": false, "the first edge": true, "the last edge of any kind": false, "marks over nothing are entered": false,
  "crossed marks are both passed over": true, "removals have no edges": true, "marks that show nowhere have no edges": false, "no mark expands": false, "every mark expands": false,
  "the nearest letter, even if deleted": true, "deletions come first": true, "a run is written from its end": true, "another equal letter is deleted": true,
}
async function exposed(faults, vectors = all) {
  const caught = { own: 0, scheduled: 0, alike: 0, processes: new Set() }
  for (const v of vectors) for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile, ...faults }), { wrong, processes } = route
    if (!wrong) {
      passed(route)
      continue
    }
    const { stage } = requests(v, wrong.at).find(({ call }) => call === wrong.call)
    failedAt(route, "candidate:" + stage)
    // The change is not passed on, nor is anything else asked of its author.
    const { calls } = processes[wrong.at]
    assert.equal(calls.length, 1 + requests(v, wrong.at).findIndex(({ call }) => call === wrong.call))
    if (calls.at(-1)[0].op === "changes") assert.ok(processes.flatMap(p => p.deliveries.flat()).every(hex => !calls.at(-1)[1].includes(hex)))
    caught[own.includes(v) ? "own" : "scheduled"]++
    caught.processes.add(wrong.at)
    if (wrong.alike) caught.alike++
  }
  return caught
}
for (const [fault, alike] of Object.entries(wrongWriters)) test(`reject a change for which the rule is: ${fault}`, async () => {
  const caught = await exposed({ author: (history, { actor }, edit) => write(history, actor, edit, fault) })
  assert.ok(caught.own, fault)
  if (alike) assert.ok(caught.alike, fault)
})

test("a resumed writer needs the flags of marks it was handed, and a peer's edges", async () => {
  // Each is right until the fresh process, which has seen no edit but its own.
  for (const [v, fault] of [[mixed, "no mark expands"], [edges, "the letter before"], [crossed, "crossed marks are both passed over"]]) {
    const route = await run(v, "candidate", { author: (history, { actor, at }, edit) => at === 2 && write(history, actor, edit, fault) })
    failedAt(route, "candidate:fresh:fresh:0:delta")
    assert.equal(route.processes[2].deliveries[0], route.result.handover)
    assert.ok(!Object.hasOwn(route.result, "fresh"))
  }
  for (const actor of ["bc", "dd"]) {
    const route = await run(mixed, "candidate", { author: (history, { at }, edit) => at === 2 && write(history, actor, edit) })
    failedAt(route, "candidate:fresh:fresh:0:delta")
  }
})

test("a live splice must write the change that was asked for", async () => {
  const splice = (index, count, insert) => ([, path]) => ["splice", path, index, count, insert]
  for (const [v, at, stage, aim, alike] of [
    [long, 1, "right:0", splice(1, 1, "é"), true],
    [long, 0, "next:0", splice(1, 1, "é"), true],
    [edges, 0, "next:0", splice(1, 1, ""), true],
    [edges, 0, "next:0", splice(0, 1, ""), true],
    [mixed, 1, "right:1", splice(1, 0, "é"), false],
    [mixed, 0, "left:0", splice(3, 0, "L"), false],
    [mixed, 2, "fresh:fresh:0", splice(4, 0, "!"), false],
  ]) {
    let edits = 0
    const index = requests(v, at).filter(x => x.call.startsWith("edit")).findIndex(x => x.stage === stage + ":edit")
    const route = await run(v, writerFor(at), { aim: (p, edit) => p.at === at && edits++ === index ? aim(edit) : undefined })
    failedAt(route, `candidate:${stage}:delta`)
    assert.match(route.result.error, /^difference at \$\/delta/)
    assert.equal(route.wrong.alike, alike, stage)
  }
})

// Exports stay right, so only the two formatting reports can expose these.
for (const [name, covers] of [
  ["text typed here is plain", (p, slot) => !p.typed.has(slot.id)],
  ["text typed elsewhere is plain", (p, slot) => p.typed.has(slot.id) || actorOf(slot.id) === "aa"],
  ["text that follows an edge is plain", (p, slot, mark, edge) => !edge(slot.elem)],
  ["a mark ends with its last old letter", (p, slot, mark) => counter(slot.id) < counter(mark.id)],
]) for (const field of ["marks", "spans"]) test(`reject ${field} in which ${name}`, async () => {
  const caught = await exposed({ show: (history, process) => {
    const at = new Map(slotsOf(history).map(slot => [slot.id, slot]))
    const wrong = read(history, (slot, mark) => covers(process, slot, mark, id => at.get(id)?.mark))
    return { ...read(history), [field]: wrong[field] }
  } }, own)
  assert.ok(caught.own)
  assert.ok(caught.processes.size > 1)
})

const pointer = reply => Object.keys(reply.objects)[0]
const change = (field, f) => p => ({ ...p.reply, [field]: f(p.reply[field], pointer(p.reply), p) })
for (const [name, v, at, stage, fault, reason] of [
  ["text is normalized", mixed, 1, "right:1", change("state", x => JSON.parse(JSON.stringify(x).normalize("NFC"))), /\$\/state/],
  ["a concurrent letter is in the other order", mixed, 0, "late", change("state", x => ({ "a~": { text: x["a~"].text.replace("Nr", "rN") } })), /\$\/state/],
  ["an emptied text disappears", long, 0, "return", p => ({ ...p.reply, state: {}, objects: {} }), /\$\/(state|objects)/],
  ["an emptied text still has a mark", long, 2, "fresh:fresh:0", change("marks", (x, p) => ({ [p]: [{ name: "b", start: 0, end: 0, value: yes }] })), /\$\/marks/],
  ["an emptied text still has a span", long, 1, "return", change("spans", (x, p) => ({ [p]: [{ text: "" }] })), /\$\/spans/],
  ["ranges are missing", mixed, 0, "left:0", p => { const { marks, ...rest } = p.reply; return rest }, /\$\/marks/],
  ["spans are missing", mixed, 2, "fresh:base", p => { const { spans, ...rest } = p.reply; return rest }, /\$\/spans/],
  ["offsets count code units", mixed, 0, "left:0", change("marks", (x, p) => ({ [p]: x[p].map(m => ({ ...m, end: m.end + 1 })) })), /\$\/marks/],
  ["the path is not escaped", mixed, 1, "joined", change("marks", (x, p) => ({ "/a~": x[p] })), /\$\/marks/],
  ["a splice is taken for a conflict", edges, 0, "joined", change("conflicts", () => ({ "/t": { "8@bb": { str: "x" }, "8@bc": { str: "x" } } })), /\$\/conflicts/],
  ["a head is missing after a join", edges, 0, "late", change("heads", x => x.slice(1)), /\$\/heads/],
  ["a dependency is missing", edges, 1, "last:0", change("graph", (x, _, p) => ({ ...x, [p.history.at(-1).hash]: p.history.at(-1).deps.slice(1) })), /\$\/graph/],
  ["a change has another actor", edges, 2, "fresh:fresh:0", change("actors", (x, _, p) => ({ ...x, [p.history.at(-1).hash]: "bc" })), /\$\/actors/],
  ["the resumed edit is not seen on return", edges, 0, "return", p => read(p.history.slice(0, -1)), /\$\//],
  ["the resumed edit is not seen on return", edges, 1, "return", p => read(p.history.slice(0, -1)), /\$\//],
]) test(`reject an observation in which ${name}: ${v.id}, process ${at} at ${stage}`, async () => {
  const { call } = asked(v).find(x => x.at === at && x.stage === stage + ":inspect")
  for (const profile of profiles) {
    let injected = 0
    const route = await run(v, writerFor(at), { profile, inject: on(at, call, p => {
      injected++
      const wrong = fault(p)
      assert.notDeepEqual(wrong, p.reply)
      return wrong
    }) })
    // The general profile drops ranges over nothing, as the protocol allows.
    if (profile === "core" && name === "an emptied text still has a mark") {
      passed(route)
      continue
    }
    assert.equal(injected, 1)
    failedAt(route, `candidate:${stage}:inspect`)
    assert.match(route.result.error, reason)
  }
})

// Reports as a binding may return them: split wherever an operation ends, and with
// removed marks. Only the general profile admits them from the candidate, whose
// profile has no bearing on a reference.
test("the narrow profile is read as reported, and the general one in normal form", async () => {
  const raw = {
    marks: x => x.flatMap(m => m.end - m.start > 1 ? [{ ...m, end: m.start + 1 }, { ...m, start: m.start + 1 }] : [m]),
    spans: x => x.flatMap(s => { const [first, ...rest] = s.text; return rest.length ? [{ ...s, text: first }, { ...s, text: rest.join("") }] : [s] }),
  }
  const removed = { marks: x => [...x, { name: "n", start: 0, end: 1, value: none }], spans: x => x.map(s => ({ ...s, marks: { ...s.marks, n: none } })) }
  const reshape = (role, field, f) => ({ inject: p => p.role === role && p.op === "inspect" && p.reply[field][pointer(p.reply)]
    ? change(field, (x, path) => ({ [path]: f(x[path]) }))(p) : undefined })
  for (const v of [mixed, edges]) for (const field of ["marks", "spans"]) for (const shape of [raw, removed]) for (const writer of writers) {
    for (const profile of profiles) passed(await run(v, writer, { profile, ...reshape("rust", field, shape[field]) }))
    passed(await run(v, writer, { profile: "core", ...reshape("candidate", field, shape[field]) }))
    const route = await run(v, writer, reshape("candidate", field, shape[field]))
    assert.equal(route.result.status, "failed")
    assert.match(route.result.stage, /^candidate:.*:inspect$/)
    assert.match(route.result.error, new RegExp(`\\$/${field}`))
  }
  // Range order never matters. Ranges that do not fit the text never pass.
  for (const profile of profiles) for (const writer of writers) {
    passed(await run(mixed, writer, { profile, ...reshape("candidate", "marks", x => x.toReversed()) }))
    for (const [start, end] of [[3, 4], [2, 1]]) for (const value of [yes, none]) {
      const route = await run(mixed, writer, { profile, ...reshape("candidate", "marks", x => [...x, { name: "n", start, end, value }]) })
      failedAt(route, "candidate:base:inspect")
      assert.match(route.result.error, /\$\/marks/)
    }
  }
})

// Faults in an export. Some entries cannot be read as a change, and some are
// intact by their own checksums but not what was made.
function other(hex) {
  const changed = Buffer.from(expand(hex))
  changed[changed.length - 1] ^= 1
  return changed
}
const broken = [
  ["the checksum of the compressed form", list => list.with(-1, frame(2, deflateRawSync(expand(list.at(-1))), sum(2, deflateRawSync(expand(list.at(-1))))))],
  ["a compressed body cut short", list => list.with(-1, frame(2, deflateRawSync(expand(list.at(-1))).subarray(0, -1), sum(1, expand(list.at(-1)))))],
  ["a byte after the compressed body", list => list.with(-1, frame(2, Buffer.concat([deflateRawSync(expand(list.at(-1))), Buffer.alloc(1)]), sum(1, expand(list.at(-1)))))],
  ["a document", list => list.with(-1, frame(0, expand(list.at(-1)), sum(0, expand(list.at(-1)))))],
  ["two changes in one entry", list => list.with(-1, always(list.at(-1)) + canonical(list.at(-1)))],
  ["the last change missing", list => list.slice(0, -1)], ["nothing", () => []],
  ["a change in both forms", list => [...list, typeOf(list.at(-1)) === 2 ? canonical(list.at(-1)) : always(list.at(-1))]],
  ["another plain change", list => list.with(-1, plain(other(list.at(-1))))], ["another compressed change", list => list.with(-1, packed(other(list.at(-1))))],
  ["an unrelated change as well", list => [...list, edges.base[0].bytes]],
]
for (const [name, mutate] of broken) test(`reject an export with ${name}, before anybody receives it`, async () => {
  for (const { at, call, stage } of exported(mixed)) {
    let wrong
    const route = await run(mixed, writerFor(at), { inject: on(at, call, p => wrong = mutate(p.reply)) })
    failedAt(route, "candidate:" + stage)
    assert.equal(route.processes[at].calls.at(-1)[1], wrong)
    assert.ok(route.processes.flatMap(p => p.deliveries).every(data => data !== wrong && data.every(hex => route.known.has(canonical(hex)))))
  }
})

test("an altered mark in an export fails although nothing shows it", async () => {
  // Two other expand flags, and a removal of another name that is not there either.
  for (const [i, f] of [[1, ops => { ops[0].expand = true }], [2, ops => { ops[1].expand = true }], [3, ops => { ops[0].name = "other" }]]) {
    const ops = clone(mixed.base[i].ops)
    f(ops)
    const wrong = transaction({ ...mixed.base[i], ops })
    assert.deepEqual(visible([...mixed.base.slice(0, i), wrong]), visible(mixed.base.slice(0, i + 1)))
    for (const { at, call, stage } of exported(mixed).filter(x => x.call.startsWith("changes"))) for (const form of [wrong.bytes, always(wrong.bytes)]) {
      const route = await run(mixed, writerFor(at), { inject: on(at, call, p => p.reply.with(i, form)) })
      failedAt(route, "candidate:" + stage)
      assert.match(route.result.error, /\$\/changes/)
    }
  }
})

test("the handover keeps the order and the carriers of the export, and every entry is checked", async () => {
  const call = handover(mixed), base = mixed.base.length
  // The writer's branch first, as its own process would export it.
  const reorder = list => {
    const sorted = list.map(canonical)
    return plan(mixed)[0].at(-2).history.map(({ bytes }) => list[sorted.indexOf(bytes)])
  }
  for (const writer of writers) {
    const route = await run(mixed, writer, { pack: distinct, rust: distinct, inject: on(1, call, p => reorder(p.reply)) })
    passed(route)
    const { processes: [, b, c], result } = route
    assert.equal(c.deliveries[0], result.handover)
    assert.equal(c.deliveries[0], b.exports[call])
    assert.notDeepEqual(result.handover.map(canonical), plan(mixed)[2][0].history.map(bytes))
  }
  const reversed = await run(mixed, "rust", { inject: on(1, call, p => [...p.reply.slice(0, base), ...p.reply.slice(base).reverse()]) })
  failedAt(reversed, "candidate:last:0:changes")
  assert.match(reversed.result.error, /\/deps$/)
  for (let i = 0; i < plan(mixed)[2][0].history.length; i++) for (const change of [hex => plain(other(hex)), hex => hex.slice(0, -2)]) {
    const route = await run(mixed, "rust", { inject: on(1, call, p => p.reply.with(i, change(p.reply[i]))) })
    failedAt(route, "candidate:last:0:changes")
    assert.equal(route.processes.length, 2)
    assert.ok(!Object.hasOwn(route.result, "handover"))
  }
})

test("an export is limited by the size of its carriers", async () => {
  const budget = 16384, [first, ...rest] = mixed.base.map(bytes), total = list => list.join("").length / 2
  const fill = n => [padded(expand(first), n), ...rest]
  let n = Math.floor((budget - total(fill(0))) / 5) + 1
  while (total(fill(n)) > budget) n--
  passed(await run(mixed, "candidate", { inject: on(0, "changes 1", () => fill(n)) }))
  const route = await run(mixed, "candidate", { inject: on(0, "changes 1", () => fill(n + 1)) })
  failedAt(route, "candidate:base:changes")
  assert.equal(route.processes.length, 1)
})

test("a product that refuses compressed changes fails where it first receives one", async () => {
  const refuse = { inject: p => {
    if (p.role === "candidate" && p.op === "apply" && p.data.some(hex => typeOf(hex) === 2)) throw Object.assign(Error("apply: request rejected"), { status: "failed" })
  } }
  for (const writer of writers) failedAt(await run(long, writer, refuse), "candidate:import")
  // Here only the peer's choice brings one: in a delta, or in what is handed over.
  passed(await run(mixed, "candidate", refuse))
  failedAt(await run(mixed, "candidate", { ...refuse, rust: always }), "candidate:joined:apply")
  const handed = await run(mixed, "candidate", { inject: p => on(1, handover(mixed), p => p.reply.map(always))(p) ?? refuse.inject(p) })
  failedAt(handed, "candidate:fresh:import")
})

test("a refused request fails, a broken peer does not, and a mutation must answer null", async () => {
  for (const { at, call, stage } of asked(mixed)) {
    for (const [properties, status] of [[{ status: "failed" }, "failed"], [{}, "infrastructure-error"]]) {
      const route = await run(mixed, writerFor(at), { inject: on(at, call, () => { throw Object.assign(Error("request rejected " + "x".repeat(600)), properties) }) })
      failedAt(route, "candidate:" + stage, status)
      assert.equal(route.result.error.length, 512)
    }
    if (/^(reset|create|apply|edit)/.test(call)) failedAt(await run(mixed, writerFor(at), { inject: on(at, call, () => []) }), "candidate:" + stage)
  }
})

test("a fault is blamed on the role that made it", async () => {
  for (const writer of writers) for (const { at, call, stage } of exported(mixed)) {
    failedAt(await run(mixed, writer, { inject: on(at, call, () => []) }), `${writerFor(at) === writer ? "candidate" : "rust"}:${stage}`)
  }
})

const without = list => list.map(c => list.filter(x => x !== c)), partial = without(core)
test("each process must offer the profile that was scheduled", async () => {
  const offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const caps of [[], core, ...partial, ...without(narrow), ["root-text-splices@1", "root-text-mark-read@1"], ["root-text-mark-read@1", "root-text-mark-splices@2"]]) {
    for (const writer of writers) failedAt(await run(mixed, writer, offer("candidate", caps)), "candidate:hello")
    // The same product can answer differently when it is opened again.
    failedAt(await run(mixed, "candidate", offer("candidate", caps, 2)), "candidate:fresh:hello")
  }
  for (const caps of [narrow, ...without(narrow), ...partial]) {
    failedAt(await run(mixed, "candidate", offer("rust", caps)), "rust:hello")
    failedAt(await run(mixed, "candidate", { profile: "core", ...offer("candidate", caps) }), "candidate:hello")
  }
  for (const caps of partial) passed(await run(mixed, "candidate", offer("candidate", [...caps, ...narrow])))
  // The general set takes precedence, also over one narrow capability alone.
  for (const more of [narrow, ...without(narrow)]) passed(await run(mixed, "candidate", { profile: "core", ...offer("candidate", [...core, ...more]) }))
})

const hello = (capabilities, version = "1") => JSON.stringify({ ok: { protocol: 2, version, capabilities } })
const answering = (...args) => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(...args))})); process.stdin.resume()`] })

test("neither half of the narrow profile, a partial core nor another profile opts in", async () => {
  for (const capabilities of [[], ...without(narrow), ["root-text-splices@1", "root-text-mark-read@1", "root-text-mark-documents@1"],
    ["root-text-splices@1", "root-text-mark-splices@1"], ...partial]) {
    const report = await markSplices("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["mark-splices", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await markSplices("control", answering(narrow, "2"), 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
})

test("the command never passes an ineligible adapter and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "mark-splices-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(1)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "mark-splices", ...args], { encoding: "utf8", maxBuffer: 2 ** 26, cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "mark-splices", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, clone(markedInputs(7)))
    assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex"))
    for (const args of [
      [], ["mixed", ...common], ["--adapter", "unknown", "--manifest", manifest], [...common, "--count", "2"],
      [...common, "--profile", "core"], [...common, "--seed", "-1"], [...common, "--seed", "2147483648"],
    ]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
      assert.ok(refused.stderr)
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

// Real processes, each replaying one recorded conversation and nothing else. At
// most three are open at once. A broken one exits badly at the end, or dies
// right after an answer, while others are still working.
const replay = `
  const [hello, scripts, broken, dies, delay] = JSON.parse(process.argv[1])
  let live = scripts.map((steps, i) => ({ steps, i })), at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return setTimeout(() => console.log(hello), delay)
    live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
    if (!live.length) process.exit(3)
    console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
    if (live.length === 1 && live[0].i === broken && at === dies) process.exit(5)
  }).on("close", () => { process.exitCode = !live.some(({ steps }) => steps.length === at) ? 4 : live[0].i === broken ? 1 : 0 })`
test("real processes get the same conversation, and each must survive it and exit cleanly", async () => {
  for (const writer of writers) {
    const recorded = await run(mixed, writer, { pack: distinct, rust: distinct })
    passed(recorded)
    const live = (broken, dies, delay = 0) => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken]), dies, role === recorded.processes[broken]?.role ? 0 : delay])] }
      }
      const peers = { candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "mark-splices" }
      return markSpliceRoute(peers, mixed, "fork", writer, writer === "rust" ? "candidate" : "rust")
    }
    assert.deepEqual(await live(), recorded.result)
    for (const [at, { role }] of recorded.processes.entries()) {
      failedAt({ result: await live(at) }, `${role}:${at === 2 ? "fresh:" : ""}exit`)
    }
    // The first process has finished left and waits while the second starts.
    const idle = requests(mixed, 0).findIndex(({ stage }) => stage === "left:1:changes") + 1
    failedAt({ result: await live(0, idle, 200) }, `${recorded.processes[0].role}:idle`)
  }
})
