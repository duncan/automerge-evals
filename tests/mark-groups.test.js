import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { changeBody } from "../runner/format.js"
import { markedGroupInputs, markGroupRoute, markGroups } from "../runner/mark-groups.js"
import { markWriteProfile } from "../runner/mark-writes.js"
import { validate } from "../runner/schema.js"

// What several marks, removals and splices in one change add to the exchange of
// tests/mark-writes.test.js. That and tests/mark-splices.test.js have the finer
// controls of gaps, carriers, observations, budgets and processes.
const core = ["core@1", "text@1", "marks@1", "spans@1", "changes@1", "conflicts@1"]
const narrow = ["root-text-mark-read@1", "root-text-mark-splices@1", "root-text-mark-writes@1", "root-text-mark-groups@1"]
const offered = { core, "mark-groups": narrow }
const writers = ["candidate", "rust"], profiles = Object.keys(offered)
const clone = value => JSON.parse(JSON.stringify(value))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Framing and compression written here, not taken from the runner.
function leb(n) {
  const out = []
  for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128)
  return Buffer.from([...out, n])
}
const digest = body => createHash("sha256").update(Buffer.concat([Buffer.from([1]), leb(body.length), body])).digest()
const frame = (type, data, body) =>
  Buffer.concat([Buffer.from("856f4a83", "hex"), digest(body).subarray(0, 4), Buffer.from([type]), leb(data.length), data]).toString("hex")
const plain = body => frame(1, body, body)
const typeOf = hex => parseInt(hex.slice(16, 18), 16)
function expand(hex) {
  const all = Buffer.from(hex, "hex")
  let at = 9
  while (all[at] > 127) at++
  const body = typeOf(hex) === 2 ? inflateRawSync(all.subarray(at + 1)) : all.subarray(at + 1)
  assert.equal(frame(typeOf(hex), all.subarray(at + 1), body), hex)
  return body
}
const canonical = hex => plain(expand(hex))
const packed = hex => frame(2, deflateRawSync(expand(hex)), expand(hex))
const threshold = hex => hex.length > 512 ? packed(hex) : hex
// Each empty stored block changes nothing, so no two processes export the same bytes.
const distinct = (hex, { at }) =>
  frame(2, Buffer.concat([...Array(at + 1).fill(Buffer.from([0, 0, 0, 255, 255])), deflateRawSync(expand(hex))]), expand(hex))

const counter = id => Number(id.split("@")[0]), actorOf = id => id.split("@")[1]
const order = (a, b) => counter(a.id) - counter(b.id) || Buffer.compare(Buffer.from(actorOf(a.id), "hex"), Buffer.from(actorOf(b.id), "hex"))
const maxOp = history => Math.max(0, ...history.map(tx => tx.start + tx.ops.length - 1))
const merge = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
function tips(history) {
  const named = new Set(history.flatMap(tx => tx.deps))
  return history.map(tx => tx.hash).filter(hash => !named.has(hash)).sort()
}
// The heads name a history in any order, and so whatever follows from it alone.
const name = history => tips(history).join()
function remember(make) {
  const known = new Map()
  return (history, ...rest) => {
    const key = JSON.stringify([name(history), ...rest])
    if (!known.has(key)) known.set(key, make(history, ...rest))
    return known.get(key)
  }
}

// A change with its operations named outright.
function transaction({ actor, seq, start, deps, ops, ...extra }) {
  const others = [...new Set(ops.flatMap(op => [op.object, op.elem, ...op.pred]).filter(id => id?.includes("@")).map(actorOf))].filter(a => a !== actor).sort()
  const ref = id => id === "_head" ? [null, 0] : [[actor, ...others].indexOf(actorOf(id)), counter(id)]
  const scalar = (value = { null: null }) => {
    const raw = Buffer.from(value.str ?? "")
    return { meta: value.str !== undefined ? raw.length * 16 + 6 : value.bool === undefined ? 0 : value.bool ? 2 : 1, value: raw.toString("hex") }
  }
  const body = changeBody(ops.map(op => {
    if (op.action === "makeText") return { key: op.key, action: 4, meta: 0 }
    const row = { obj: ref(op.object), elem: ref(op.elem), links: op.pred.map(ref) }
    if (op.action === "del") return { ...row, action: 3, meta: 0 }
    if (op.action === "insert") return { ...row, insert: true, action: 1, ...scalar(op.value) }
    return { ...row, insert: true, action: 7, expand: op.expand, ...scalar(op.value), ...(op.action === "markBegin" && { name: op.name }) }
  }), { actor, seq, start, deps, others, ...extra })
  return { actor, seq, start, deps, ops, hash: digest(body).toString("hex"), bytes: plain(body) }
}
// Rows of one new change. A number stands for the row at that index, so that a
// faulty writer can drop or move rows and still give every one an ID.
function append(history, actor, rows, { seq = history.filter(tx => tx.actor === actor).length + 1, start = maxOp(history) + 1, deps = tips(history), ...extra } = {}) {
  const ops = rows.map((row, i) => {
    const elem = typeof row.elem === "number" ? `${start + row.elem}@${actor}` : row.elem
    return { object: "1@aa", ...row, id: `${start + i}@${actor}`, elem, pred: row.action === "del" ? [elem] : [] }
  })
  return [...history, transaction({ actor, seq, start, deps, ops, ...extra })]
}

// Every slot of the text, by visiting the tree of insertions from the greatest
// ID down. Written apart from the runner's model.
const slotsOf = remember(history => {
  const ops = history.flatMap(tx => tx.ops), gone = new Set(ops.filter(op => op.action === "del").map(op => op.elem))
  const children = Map.groupBy(ops.filter(op => op.action !== "makeText" && op.action !== "del"), op => op.elem)
  const slots = [], open = []
  const visit = elem => open.push(...(children.get(elem) ?? []).sort(order))
  for (visit("_head"); open.length; visit(slots.at(-1).id)) slots.push(open.pop())
  return slots.map(op => ({ ...op, letter: op.action === "insert", shown: op.action === "insert" && !gone.has(op.id),
    mark: op.action === "markEnd" ? `${counter(op.id) - 1}@${actorOf(op.id)}` : op.id }))
})
const shownIn = history => slotsOf(history).filter(slot => slot.shown)
const textOf = history => shownIn(history).map(slot => slot.value.str).join("")

// The pinned gap. Follow the last begin that expands or end that does not, unless
// it is within a mark that is passed over: one that expands at its begin and has
// both edges in the gap. A mark that begins in one passed over, and ends after
// it, is not passed over itself. A stale writer leaves out some of its own edges,
// or follows a letter that it has erased.
function gap(history, index, { unseen = () => false, erased = () => false } = {}) {
  const slots = slotsOf(history), shown = shownIn(history), at = slot => slot ? slots.indexOf(slot) : -1
  const between = slots.slice(at(shown[index - 1]) + 1, index < shown.length ? at(shown[index]) : slots.length)
  const edges = between.filter(slot => !slot.letter && !unseen(slot))
  const whole = edges.flatMap((slot, i) => {
    const end = edges.findLastIndex(other => other.mark === slot.mark)
    return slot.action === "markBegin" && slot.expand && end > i ? [[i, end]] : []
  })
  const passed = ([from, to]) => !whole.some(other => other[0] < from && from < other[1] && other[1] < to && passed(other))
  const closed = whole.filter(passed)
  const stops = edges.filter((slot, i) => slot.expand === (slot.action === "markBegin") && !closed.some(([from, to]) => from <= i && i <= to))
  return (between.findLast(slot => slot.letter && erased(slot)) ?? stops.at(-1) ?? shown[index - 1])?.id ?? "_head"
}

// One edit as a change of its own, resolved in the text as it is by then.
function single(history, actor, [action, [key], from, to, ...rest], stale = {}) {
  assert.equal(key, history[0].ops[0].key)
  const shown = shownIn(history)
  if (action === "splice") {
    const [text] = rest
    assert.ok(from >= 0 && to >= 0 && from + to <= shown.length)
    const rows = [...[...text].map((str, i) => ({ action: "insert", elem: i ? i - 1 : gap(history, from, stale.text), value: { str } })),
      ...shown.slice(from, from + to).map(({ id }) => ({ action: "del", elem: id }))]
    return rows.length ? append(history, actor, rows) : history
  }
  assert.ok(["mark", "unmark"].includes(action) && from >= 0 && from <= to && to <= shown.length)
  const [mark, value, flag] = action === "mark" ? rest : [rest[0], { null: null }, rest[1]]
  const before = flag === "before" || flag === "both", after = flag === "after" || flag === "both"
  if (from === to && !before && !after && !stale.writesNothing) return history
  return append(history, actor, [{ action: "markBegin", elem: gap(history, from, stale.begin), name: mark, value, expand: before },
    { action: "markEnd", elem: from === to ? 0 : gap(history, to, stale.end), expand: after }])
}
// What a group adds does not depend on the order of the history before it either.
function extending(make) {
  const added = remember((history, ...rest) => make(history, ...rest).slice(history.length))
  return (history, ...rest) => added(history, ...rest).length ? [...history, ...added(history, ...rest)] : history
}
const singles = extending((history, actor, group) => group.reduce((all, edit) => single(all, actor, edit), history))
// Regroup single edits. They number the same operations, and only their changes
// are replaced by one. This is not how the runner's model stages a group.
function rowsBetween(history, actor, staged) {
  const start = maxOp(history) + 1
  return staged.slice(history.length).flatMap(tx => tx.ops).map(({ id, object, pred, elem, ...row }) =>
    ({ ...row, elem: actorOf(elem) === actor && counter(elem) >= start ? counter(elem) - start : elem }))
}
const rowsOf = (history, actor, group) => rowsBetween(history, actor, singles(history, actor, group))
const write = extending((history, actor, group) => {
  const rows = rowsOf(history, actor, group)
  return rows.length ? append(history, actor, rows) : history
})

// What a history shows, by asking of each letter which marks lie around it. A
// fault leaves marks out, or decides between two of one name.
const none = { null: null }
function look(history, covers = () => true, later = order) {
  const [text] = history[0].ops, slots = slotsOf(history), place = new Map(slots.map(({ id }, i) => [id, i])), ranges = [], runs = []
  const marks = slots.filter(slot => slot.action === "markBegin").sort(later)
    .map(slot => [slot, place.get(slot.id), place.get(`${counter(slot.id) + 1}@${actorOf(slot.id)}`)])
  let before
  for (const [at, slot] of shownIn(history).entries()) {
    const i = place.get(slot.id), winners = new Map(marks.filter(([mark, from, to]) => from < i && i < to && covers(mark, slot)).map(([{ name, value }]) => [name, value]))
    const shown = Object.fromEntries([...winners].filter(([, value]) => !same(value, none)).sort(([a], [b]) => a < b ? -1 : 1))
    for (const [name, value] of Object.entries(shown)) {
      const last = ranges.findLast(range => range.name === name)
      if (last?.end === at && same(last.value, value)) last.end++
      else ranges.push({ name, start: at, end: at + 1, value })
    }
    if (before && same(before, shown)) runs.at(-1).text += slot.value.str
    else runs.push({ text: slot.value.str, ...(Object.keys(shown).length && { marks: shown }) })
    before = shown
  }
  const pointer = "/" + text.key.replaceAll("~", "~0").replaceAll("/", "~1"), report = list => list.length ? { [pointer]: list } : {}
  return {
    state: { [text.key]: { text: runs.map(run => run.text).join("") } }, objects: { [pointer]: text.id }, conflicts: {}, heads: tips(history),
    graph: Object.fromEntries(history.map(tx => [tx.hash, tx.deps])), actors: Object.fromEntries(history.map(tx => [tx.hash, tx.actor])),
    marks: report(ranges), spans: report(runs),
  }
}
const read = remember(history => look(history))
const spansOf = history => Object.values(read(history).spans)[0] ?? []
const looksLike = (a, b) => same(spansOf(a), spansOf(b))
// Plain text, and [text|name,name=value] for what is marked.
const spell = history => spansOf(history).map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks)
  .map(([name, value]) => name + (value.bool ? "" : "=" + JSON.stringify(Object.values(value)[0]))).join()}]` : text).join("")

// Vectors worked by hand. Every edge in a base is given with its anchor. Letters
// are numbered from 2 by aa.
const yes = { bool: true }, str = s => ({ str: s })
const mark = (start, end, name, expand, value = yes) => ["mark", start, end, name, value, expand]
const unmark = (start, end, name, expand) => ["unmark", start, end, name, expand]
const splice = (index, count, insert) => ["splice", index, count, insert]
function vector(id, key, text, marks, steps, actors = {}) {
  const on = group => group.map(([action, ...rest]) => [action, [key], ...rest]), { left, right, ...others } = steps
  let base = append([], "aa", [{ action: "makeText", object: "_root", key },
    ...[...text].map((str, i) => ({ action: "insert", elem: i ? `${i + 1}@aa` : "_head", value: { str } }))])
  for (const [from, to, name, before, after] of marks) {
    base = append(base, "aa", [{ action: "markBegin", elem: from, name, value: yes, expand: before }, { action: "markEnd", elem: to, expand: after }])
  }
  return { id, ...actors, base, input: base.map(tx => threshold(tx.bytes)), left: left.map(on), right: right.map(on),
    ...Object.fromEntries(Object.entries(others).map(([label, group]) => [label, on(group)])) }
}

// A bold end goes outside the end of a link made just before. right erases the
// letter that it marked. last marks twice and types at both edges, where only
// the first mark expands. fresh meets every edge that is left over.
const edges = vector("edges", "a/~", "ab", [], {
  left: [[mark(0, 1, "l", "none"), mark(0, 1, "b", "after")]],
  right: [[splice(1, 0, "X"), mark(1, 2, "b", "both"), splice(1, 1, "")]],
  next: [splice(1, 0, "N"), unmark(0, 1, "b", "none")],
  late: [mark(1, 1, "z", "after"), splice(1, 0, "L"), splice(0, 1, "")],
  last: [mark(0, 3, "r", "both", str("1")), mark(0, 3, "r", "none", str("2")), splice(3, 0, "Z"), splice(0, 0, "Y")],
  fresh: [splice(1, 3, ""), mark(1, 1, "q", "none"), unmark(0, 1, "r", "after"), splice(1, 0, "e\u0301")],
})
// Four groups without effect, two of them with two heads before them. The other
// groups write changes that show nothing.
const quiet = vector("quiet", "t", "xy", [["_head", "2@aa", "m", true, false]], {
  left: [[mark(0, 0, "m", "none"), splice(1, 0, "")], [mark(1, 1, "m", "after"), splice(1, 0, "p"), splice(1, 1, "")]],
  right: [[unmark(2, 2, "n", "none"), unmark(0, 2, "n", "both")]],
  next: [unmark(1, 1, "m", "none"), splice(0, 0, "")], late: [mark(0, 0, "n", "none"), splice(2, 0, "")],
  last: [splice(1, 0, ""), mark(2, 2, "m", "none")], fresh: [mark(1, 2, "m", "none"), unmark(1, 2, "m", "none")],
})
// left deletes and then links, so the link takes in what right typed there. Later
// groups type between, erase under and replace marks of both.
const mixed = vector("mixed", "\ufeffk", "abc", [], {
  left: [[splice(1, 1, ""), mark(1, 2, "l", "none")]],
  right: [[splice(2, 0, "x"), mark(0, 1, "b", "none"), mark(1, 2, "b", "none")]],
  next: [splice(1, 0, "M"), splice(3, 1, ""), mark(1, 3, "k", "after")],
  late: [splice(1, 1, ""), splice(1, 0, "N"), unmark(0, 2, "b", "both")],
  last: [mark(1, 4, "k", "none", { bool: false }), splice(1, 3, ""), splice(1, 0, "Z")],
  fresh: [splice(0, 1, "\u{1f4a1}"), unmark(1, 2, "k", "before"), splice(1, 0, "f")],
}, { leftActor: "bb00", rightActor: "bb" })
const own = [edges, quiet, mixed], scheduled = markedGroupInputs(42), all = [...own, ...scheduled]
const named = id => all.find(v => v.id === id) ?? assert.fail("no vector " + id)
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]

// Each process's history at each step, derived here rather than taken from a route.
const plans = new Map()
function plan(v) {
  if (plans.has(v)) return plans.get(v)
  const [aa, bb] = actorsOf(v), end = steps => steps.at(-1).history
  const author = (label, from, actor, groups) => groups.reduce((steps, group, i) => {
    const before = steps.at(-1)?.history ?? from
    return [...steps, { stage: `${label}:${i}`, group, before, history: write(before, actor, group) }]
  }, [])
  const receive = (stage, before, other) => [{ stage, before, history: merge(before, other) }]
  const base = receive("base", [], v.base), left = author("left", v.base, aa, v.left), right = author("right", v.base, bb, v.right)
  const joined = receive("joined", end(left), end(right)), next = author("next", end(joined), aa, [v.next])
  const late = author("late", end(right), bb, [v.late]), met = receive("joined", end(late), end(next)), last = author("last", end(met), bb, [v.last])
  const seenLate = receive("late", end(next), end(late)), seenLast = receive("last", end(seenLate), end(last))
  const fresh = author("fresh:fresh", end(last), aa, [v.fresh])
  plans.set(v, [
    [base, left, joined, next, seenLate, seenLast, receive("return", end(seenLast), end(fresh))].flat(),
    [base, right, late, met, last, receive("return", end(last), end(fresh))].flat(),
    [receive("fresh:base", [], end(last)), fresh].flat(),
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
    const { stage, group, before, history } = step
    if (group) {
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

// Live synthetic processes, which share only what one exported and the route
// delivered. Each resolves its own groups and reads its own history. Faults
// replace a reply (inject), the changes made of a group (author) or the report
// (show). The candidate's first wrong reply is noted.
async function run(v, writer, { profile = "mark-groups", pack = threshold, inject = () => {}, author = () => {}, show = () => {}, offers = () => {} } = {}) {
  const processes = [], known = new Map(v.base.map(tx => [tx.bytes, tx])), seen = {}
  async function session(role, visit) {
    const counts = {}, process = { role, at: processes.length, calls: [], reads: [], exports: {}, deliveries: [] }
    processes.push(process)
    let history, before
    await visit({ capabilities: offers(role, process.at) ?? (role === "rust" ? core : offered[profile]), call: async request => {
      const { op, doc, since, data } = request
      let reply = null, name = op
      validate("request", request)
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
        before = history
        const honest = write(before, process.actor, request.do)
        history = (role === "candidate" && author(before, process, request.do)) || honest
        if (tips(history).join() !== tips(honest).join()) seen.wrong ??= { at: process.at, call: `delta ${(counts.delta ?? 0) + 1}`, before, history, honest }
        for (const tx of history.slice(before.length)) known.set(tx.bytes, tx)
      } else if (op === "inspect") {
        const honest = read(history)
        process.reads.push(spell(history))
        reply = (role === "candidate" && show(history, process)) || honest
        if (!same(reply, honest)) seen.wrong ??= { at: process.at, call: `inspect ${(counts.inspect ?? 0) + 1}` }
      } else if (op === "changes") {
        if (since.length) {
          assert.deepEqual(since, tips(before))
          name = "delta"
        }
        reply = history.slice(since.length ? before.length : 0).map(tx => pack(tx.bytes, process))
      } else assert.equal(op, "reset")
      counts[name] = (counts[name] ?? 0) + 1
      const call = `${name} ${counts[name]}`
      reply = inject({ role, at: process.at, call, op, data, reply, history }) ?? clone(reply)
      if (op === "changes") process.exports[call] = reply
      process.calls.push([request, reply])
      return reply
    } })
  }
  const result = await markGroupRoute({ candidate: "candidate", rust: "rust", profile }, v, "fork", writer, writer === "rust" ? "candidate" : "rust", session)
  return { processes, result, known, wrong: seen.wrong }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], `${r.id}: ${r.error}`)
// Which role writes, so that the candidate is the process at an index.
const writerFor = at => at === 1 ? "rust" : "candidate"
const on = (at, call, f) => p => p.at === at && p.call === call ? f(p) : undefined
const delivered = ({ processes }) => processes.flatMap(p => p.deliveries.flat())
const refuse = (properties = { status: "failed" }) => { throw Object.assign(Error("request rejected"), properties) }

test("the schedule has groups of marks, removals and splices within the request limit", () => {
  assert.equal(new Set(scheduled.map(v => v.id)).size, scheduled.length)
  assert.deepEqual(clone(markedGroupInputs(42)), clone(scheduled))
  const several = new Set(), kinds = new Set()
  for (const v of scheduled) {
    assert.deepEqual(v.input.map(canonical), v.base.map(tx => tx.bytes), v.id)
    assert.deepEqual(v.input.map(typeOf), v.base.map(tx => tx.bytes.length > 512 ? 2 : 1), v.id)
    for (const [at, steps] of plan(v).entries()) for (const { group, ...step } of steps.filter(step => step.group)) {
      validate("request", { op: "edit", doc: "a", do: group })
      assert.ok(group.length >= 1 && group.length <= 16, v.id)
      if (group.length > 1 && effective(step)) several.add(at)
      for (const [i, [action]] of group.entries()) if (i) kinds.add(`${group[i - 1][0]}, ${action}`)
    }
  }
  // Both sides write groups, and so does the resumed writer.
  assert.deepEqual([...several].sort(), [0, 1, 2])
  for (const pair of ["mark, splice", "splice, mark", "mark, mark", "mark, unmark"]) assert.ok(kinds.has(pair), pair)
})

// Worked by hand: what each process shows, and every change in order as begins
// and ends, letters, each with the slot it follows, and deletions.
for (const [v, shown, changes] of [
  [edges, [
    ["ab", "[a|b,l]b", "[a|b,l]b", "[a|l][N|b,l]b", "[L|l][N|b,l]b", '[Y|r="1"][L|l,r="2"][N|b,l,r="2"][b|r="2"][Z|r="1"]', 'Ye\u0301[Z|r="1"]'],
    ["ab", "ab", "Lb", "[L|l][N|b,l]b", '[Y|r="1"][L|l,r="2"][N|b,l,r="2"][b|r="2"][Z|r="1"]', 'Ye\u0301[Z|r="1"]'],
    ['[Y|r="1"][L|l,r="2"][N|b,l,r="2"][b|r="2"][Z|r="1"]', 'Ye\u0301[Z|r="1"]'],
  ], {
    left: [["_head [l", "2@aa ]", "_head [b", "5@bb ]+"]], right: [["2@aa X", "2@aa [b+", "4@bc ]+", "-4@bc"]], next: [["2@aa N", "_head [b", "2@aa ]"]],
    late: [["2@aa [z", "8@bc ]+", "2@aa L", "-2@aa"]], last: [["_head [r+", "3@aa ]+", "12@bc [r", "3@aa ]", "15@bc Z", "12@bc Y"]],
    fresh: [["-10@bc", "-8@bb", "-3@aa", "12@bc [r", "15@bc ]+", "15@bc e", "23@bb \u0301"]],
  }],
  [quiet, [Array(8).fill("[x|m]y"), Array(6).fill("[x|m]y"), Array(2).fill("[x|m]y")], {
    left: [["5@aa [m", "6@bb ]+", "5@aa p", "-8@bb"]], right: [["4@aa [n+", "3@aa ]+"]], next: [], late: [], last: [],
    fresh: [["5@aa [m", "3@aa ]", "5@aa [m", "11@bb ]"]],
  }],
  [mixed, [
    ["abc", "a[c|l]", "[a|b][xc|l]", "[a|b][Mx|k,l]", "a[NMx|k,l]", "a[Z|k]", "\u{1f4a1}fZ"],
    ["abc", "[ab|b]xc", "aNxc", "a[NMx|k,l]", "a[Z|k]", "\u{1f4a1}fZ"],
    ["a[Z|k]", "\u{1f4a1}fZ"],
  ], {
    left: [["-3@aa", "2@aa [l", "4@aa ]"]], right: [["3@aa x", "_head [b", "2@aa ]", "7@bb [b", "3@aa ]"]], next: [["9@bb M", "-4@aa", "9@bb [k", "7@bb00 ]+"]],
    late: [["-3@aa", "9@bb N", "_head [b+", "11@bb ]+"]], last: [["9@bb [k", "7@bb00 ]", "-11@bb", "-10@bb00", "-5@bb", "15@bb Z"]],
    fresh: [["12@bb \u{1f4a1}", "-2@aa", "15@bb [k+", "19@bb ]", "22@bb00 f"]],
  }],
]) test(`hand-worked groups and what they show: ${v.id}`, async () => {
  const spelled = ({ action, elem, name, value, expand }) => action === "del" ? "-" + elem
    : `${elem} ${action === "insert" ? value.str : (action === "markBegin" ? "[" + name : "]") + (expand ? "+" : "")}`
  for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile })
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads), shown)
    for (const [label, expected] of Object.entries(changes)) {
      assert.deepEqual(route.result[label].map(hex => route.known.get(canonical(hex)).ops.map(spelled)), expected, label)
    }
  }
})

test("both roles and profiles ask for whole groups, and every delivery is exactly what was exported", async () => {
  for (const v of all) for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile, pack: distinct }), { processes: [a, b, c], processes, result: r } = route
    passed(route)
    const reader = writer === "rust" ? "candidate" : "rust", [aa, bb] = actorsOf(v)
    assert.deepEqual([r.id, r.writer, r.reader], [v.id, writer, reader])
    assert.deepEqual(processes.map(p => [p.role, p.actor]), [[writer, aa], [reader, bb], [writer, aa]])
    for (const [at, { calls }] of processes.entries()) {
      // One request for each group, even if it has no effect.
      assert.deepEqual(calls.filter(([q]) => q.op === "edit").map(([q]) => q.do), [[...v.left, v.next], [...v.right, v.late, v.last], [v.fresh]][at])
      assert.deepEqual(calls.map(([q]) => q.op === "changes" && q.since.length ? "delta" : q.op), requests(v, at).map(({ call }) => call.split(" ")[0]))
    }
    const deltas = (p, from, to) => Object.entries(p.exports).filter(([call]) => call.startsWith("delta")).slice(from, to).flatMap(([, list]) => list)
    const left = deltas(a, 0, v.left.length), next = deltas(a, v.left.length), fresh = deltas(c, 0)
    const right = deltas(b, 0, v.right.length), late = deltas(b, v.right.length, v.right.length + 1), last = deltas(b, v.right.length + 1)
    const sent = (...batches) => batches.filter(batch => batch.length)
    assert.deepEqual(a.deliveries, sent(v.input, right, late, last, fresh))
    assert.deepEqual(b.deliveries, sent(v.input, [...left, ...next], fresh))
    assert.deepEqual(c.deliveries, [b.exports[requests(v, 1).find(({ stage }) => stage === "last:0:changes").call]])
    assert.equal(c.deliveries[0], r.handover)
    assert.deepEqual([r.left, r.right, r.next, r.late, r.last, r.fresh], [left, right, next, late, last, fresh])
  }
})

test("the resumed writer continues after every operation of the groups it was handed", async () => {
  for (const [v, seq, start, heads] of [[edges, 3, 18, 1], [quiet, 2, 10, 2], [mixed, 3, 20, 1]]) for (const writer of writers) {
    const { result, known } = await run(v, writer), [tx] = result.fresh.map(hex => known.get(canonical(hex)))
    assert.deepEqual([tx.actor, tx.seq, tx.start, tx.deps.length], [actorsOf(v)[0], seq, start, heads])
  }
})

// Faulty writers. First those that change the rows of an honest group into those
// of another intact change. Pairs stay pairs.
const isOwn = elem => typeof elem === "number"
function pick(rows, places) {
  return places.map(i => ({ ...rows[i], elem: isOwn(rows[i].elem) ? places.indexOf(rows[i].elem) : rows[i].elem }))
}
const erasedRows = rows => new Set(rows.filter(row => row.action === "del" && isOwn(row.elem)).map(row => row.elem))
// Hang what follows a dropped row from the nearest one before it that stays.
function drop(rows, gone) {
  const up = elem => isOwn(elem) && gone.has(elem) ? up(rows[elem].elem) : elem
  const kept = [...rows.keys()].filter(i => !gone.has(i) && !(rows[i].action === "del" && gone.has(rows[i].elem)))
  return pick(rows.map(row => row.action === "del" ? row : { ...row, elem: up(row.elem) }), kept)
}
const rules = {
  "deletions are written last": rows => pick(rows, [...rows.keys()].sort((a, b) => (rows[a].action === "del") - (rows[b].action === "del") || a - b)),
  "letters typed and erased leave no trace": rows => drop(rows, erasedRows(rows)),
  "marks left over nothing are dropped": (rows, staged, id) => {
    const slots = slotsOf(staged), at = i => slots.findIndex(slot => slot.id === id(i))
    return drop(rows, new Set(rows.flatMap(({ action }, i) => action === "markBegin" && !slots.slice(at(i), at(i + 1)).some(slot => slot.shown) ? [i, i + 1] : [])))
  },
}
const ruled = rule => (history, { actor }, group) => {
  const start = maxOp(history) + 1, rows = rules[rule](rowsOf(history, actor, group), singles(history, actor, group), i => `${start + i}@${actor}`)
  return rows.length ? append(history, actor, rows) : history
}
// Then those that place something where it belonged before the group.
const stale = choose => (history, { actor }, group) => {
  const first = maxOp(history) + 1, made = ({ id }) => actorOf(id) === actor && counter(id) >= first
  const old = new Set(shownIn(history).map(({ id }) => id))
  const faults = choose({ unseen: { unseen: made }, erased: { erased: ({ id, shown }) => !shown && old.has(id) } })
  const rows = rowsBetween(history, actor, group.reduce((all, edit) => single(all, actor, edit, faults), history))
  return rows.length ? append(history, actor, rows) : history
}
// And those that are honest about another group.
const instead = change => (history, { actor }, group) => write(history, actor, change(group, history, actor))
const ends = ([action, , from, to]) => action === "splice" ? [from, from + to] : [from, to]
const moved = ([action, path, from, to, ...rest], at) => {
  const [a, b] = [at(from), at(action === "splice" ? from + to : to)]
  return [action, path, a, action === "splice" ? Math.max(0, b - a) : Math.max(a, b), ...rest]
}
// Every position names the text before the group, as far as it has one.
function frozen(group, history) {
  const length = shownIn(history).length, done = []
  return group.map(edit => {
    const old = ends(edit).map(at => Math.min(at, length)), [from, to] = old
    const shift = at => done.reduce((n, d) => d.from < at || d.from === at && d.to === at ? n + d.size - (Math.min(d.to, at) - d.from) : n, at)
    const [action, path, , , ...rest] = edit, result = moved([action, path, from, action === "splice" ? to - from : to, ...rest], shift)
    if (action === "splice") done.push({ from, to, size: [...rest[0]].length })
    return result
  })
}
// Marks wait until all text is there, and keep their letters as it changes.
function textFirst(group) {
  const through = (at, [, , index, count, insert]) => at <= index ? at : at >= index + count ? at - count + [...insert].length : index
  return [...group.filter(([action]) => action === "splice"), ...group.flatMap((edit, i) => edit[0] === "splice" ? []
    : [moved(edit, at => group.slice(i).filter(([action]) => action === "splice").reduce(through, at))])]
}
const isMark = edit => edit && edit[0] !== "splice"
// A mark goes if a later one of its name covers it before the text changes.
const covered = group => group.filter((edit, i) => {
  const after = group.slice(i + 1), until = after.findIndex(other => !isMark(other))
  return !isMark(edit) || !after.slice(0, until < 0 ? undefined : until).some(other => other[4] === edit[4] && other[2] <= edit[2] && other[3] >= edit[3])
})
const joinNeighbors = group => group.reduce((all, edit) => {
  const last = all.at(-1)
  return isMark(edit) && isMark(last) && last[3] === edit[2] && same([last[0], last.slice(4)], [edit[0], edit.slice(4)])
    ? [...all.slice(0, -1), [...last.slice(0, 3), edit[3], ...edit.slice(4)]] : [...all, edit]
}, [])
// The smallest single splice that gives the same text, and then, for each name,
// marks on the letters that still show something else.
function net(group, history, actor) {
  const before = [...textOf(history)], staged = singles(history, actor, group), after = [...textOf(staged)], path = group[0][1]
  let from = 0, tail = 0
  while (from < Math.min(before.length, after.length) && before[from] === after[from]) from++
  while (tail < Math.min(before.length, after.length) - from && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  const typed = ["splice", path, from, before.length - tail - from, after.slice(from, after.length - tail).join("")]
  const letters = view => spansOf(view).flatMap(({ text, marks = {} }) => [...text].map(() => marks))
  const have = letters(write(history, actor, [typed])), want = letters(staged), edits = [typed]
  for (const name of new Set([...have, ...want].flatMap(Object.keys))) for (const [i, marks] of want.entries()) {
    if (same(have[i][name], marks[name])) continue
    const last = edits.at(-1), value = marks[name] ?? none
    if (last[4] === name && last[3] === i && same(last[5], value)) last[3]++
    else edits.push(["mark", path, i, i + 1, name, value, "none"])
  }
  return edits
}
// Positions of the later edits count code units.
function units(group, history, actor) {
  let staged = history
  return group.map((edit, i) => {
    const text = textOf(staged), fixed = i ? moved(edit, at => [...text.slice(0, at)].length) : edit
    staged = single(staged, actor, fixed)
    return fixed
  })
}
// A writer that keeps count itself, and counts wrongly after each of its groups.
const counting = count => (history, process, group) => {
  const rows = rowsOf(history, process.actor, group), seq = history.filter(tx => tx.actor === process.actor).length + 1, start = maxOp(history) + 1
  const spent = process.spent ??= { seq: 0, start: 0 }
  const change = rows.length ? append(history, process.actor, rows, { seq: seq + spent.seq, start: start + spent.start }) : history
  count(spent, rows, group)
  return change
}
// A change with honest rows but other metadata.
const headed = metadata => (history, { actor }, group) => {
  const rows = rowsOf(history, actor, group), before = history.findLast(tx => tx.actor === actor)
  return rows.length ? append(history, actor, rows, metadata(before)) : history
}

// Where each must fail first, at left:0 unless another stage is named. The path
// tells a wrong number of changes from one wrong change.
const wrongWriters = {
  "each edit is a change": [(history, { actor }, group) => singles(history, actor, group), "length",
    ["edges", "edges right:0", "quiet left:1", "mixed", "mixed right:0", "mark-type", "type-mark", "delete-link", "aliases", "size-256"]],
  "only the net result is written": [instead(net), null,
    ["edges", "edges right:0", "quiet left:1", "quiet right:0", "mixed next:0", "mixed right:0", "mark-unmark", "erased-mark"]],
  "positions are of the text before the group": [instead(frozen), null,
    ["edges next:0", "edges right:0", "quiet left:1", "mixed", "mixed right:0", "type-mark", "live-positions"]],
  "text does not see the edges made before it": [stale(({ unseen }) => ({ text: unseen })), "0",
    ["edges last:0", "mixed fresh:fresh:0", "mixed last:0", "mark-type", "two-starts", "link-against-bold"]],
  "a mark does not begin at the edges made before it": [stale(({ unseen }) => ({ begin: unseen })), "0", ["edges last:0", "mixed right:0", "same-name", "adjacent"]],
  "a mark does not end at the edges made before it": [stale(({ unseen }) => ({ end: unseen })), "0", ["edges", "quiet fresh:fresh:0", "two-ends", "unmark-mark"]],
  "a mark begins at a letter that the group erased": [stale(({ erased }) => ({ begin: erased })), "0", ["mixed", "delete-link"]],
  "a mark ends at a letter that the group erased": [stale(({ erased }) => ({ end: erased })), "0", ["edges fresh:fresh:0", "mixed next:0"]],
  "text is written before marks": [instead(textFirst), "0",
    ["edges fresh:fresh:0", "edges right:0", "quiet left:1", "mixed fresh:fresh:0", "mixed last:0", "mark-type", "link-delete"]],
  "deletions are written last": [ruled("deletions are written last"), "0", ["edges fresh:fresh:0", "mixed", "mixed late:0", "delete-link", "delete-marked"]],
  "a mark covered by a later one is dropped": [instead(covered), null, ["edges last:0", "quiet fresh:fresh:0", "same-name", "mark-unmark", "unmark-mark"]],
  "equal neighbors become one mark": [instead(joinNeighbors), "0", ["mixed right:0", "adjacent"]],
  "letters typed and erased leave no trace": [ruled("letters typed and erased leave no trace"), null,
    ["edges right:0", "quiet left:1", "erased-mark", "erased-mark-both"]],
  "marks left over nothing are dropped": [ruled("marks left over nothing are dropped"), null,
    ["edges right:0", "quiet left:1", "mixed last:0", "emptied", "empty-marks", "delete-marked"]],
  "later positions count code units": [instead(units), null, ["mixed fresh:fresh:0", "astral"]],
  "only the first edit is written": [instead(group => group.slice(0, 1)), null,
    ["edges", "edges right:0", "quiet left:1", "quiet right:0", "mixed", "mixed right:0", "mark-type", "hidden-budget"]],
  "the last edit is lost": [instead(group => group.slice(0, -1)), null,
    ["edges", "edges right:0", "quiet left:1", "quiet right:0", "mixed", "mixed right:0", "mark-type", "hidden-budget"]],
  "an empty mark that never expands is written": [(history, { actor }, group) => {
    const rows = rowsBetween(history, actor, group.reduce((all, edit) => single(all, actor, edit, { writesNothing: true }), history))
    return rows.length ? append(history, actor, rows) : history
  }, null, ["edges fresh:fresh:0", "quiet", "quiet right:0", "empty-marks", "all-empty"]],
  "a group without effect is a change": [(history, { actor }, group) => append(history, actor, rowsOf(history, actor, group)), "length",
    ["quiet", "quiet late:0", "all-empty"]],
  "a group without effect spends a sequence number": [counting((spent, rows) => { spent.seq += !rows.length }), "0", ["quiet left:1", "all-empty left:1"]],
  "a group without effect spends a counter": [counting((spent, rows) => { spent.start += !rows.length }), "0", ["quiet left:1", "all-empty left:1"]],
  "each edit spends a sequence number": [counting((spent, rows, group) => { spent.seq += rows.length && group.length - 1 }), "0",
    ["edges next:0", "edges late:0", "mixed next:0", "mixed late:0", "mark-type next:0"]],
  "counters continue after the first operation of a group": [headed(before => before && { start: before.start + 1 }), "0",
    ["edges next:0", "edges late:0", "quiet fresh:fresh:0", "mixed next:0", "mixed late:0", "mark-type next:0", "erased-mark next:0"]],
  "an edit spends one counter, however many operations it needs": [counting((spent, rows, group) => { spent.start -= rows.length && rows.length - group.length }), "0",
    ["edges next:0", "edges late:0", "mixed next:0", "mixed late:0", "mark-type next:0"]],
  "a group depends on its author's last change alone": [headed(before => before && { deps: [before.hash] }), "0",
    ["edges next:0", "edges last:0", "quiet fresh:fresh:0", "mixed next:0", "mixed last:0", "mark-type next:0"]],
  "a group is dated": [headed(() => ({ time: 1 })), "0", ["edges", "edges right:0", "quiet left:1", "quiet right:0", "mixed", "mixed right:0", "mark-type"]],
}
// The first wrong change fails at once. It is not passed on, nor is anything else
// asked of its author.
function caught(route, v) {
  const { wrong, processes, result } = route, list = requests(v, wrong.at), index = list.findIndex(({ call }) => call === wrong.call)
  failedAt(route, "candidate:" + list[index].stage)
  assert.equal(processes[wrong.at].calls.length, index + 1)
  const sent = processes[wrong.at].exports[wrong.call] ?? []
  assert.ok(delivered(route).every(hex => !sent.includes(hex)))
  return result
}
for (const [fault, [author, path, where]] of Object.entries(wrongWriters)) test(`reject a writer if ${fault}`, async () => {
  const stages = where.map(place => place.split(" ")).map(([id, label = "left:0"]) => [named(id).id, label])
  for (const v of all) for (const writer of writers) {
    // Of the stages named here, the one that belongs to the candidate in this role.
    const expected = stages.find(([id, label]) => id === v.id && writer === (/^(right|late|last)/.test(label) ? "rust" : "candidate"))?.[1]
    for (const profile of own.includes(v) ? profiles : ["mark-groups"]) {
      const route = await run(v, writer, { profile, author }), { wrong } = route
      if (!wrong) {
        passed(route)
        assert.equal(expected, undefined, `${v.id} does not tell`)
        continue
      }
      if (expected || own.includes(v)) assert.equal(route.result.stage, `candidate:${expected}:delta`, v.id)
      const { error } = caught(route, v), wrote = wrong.history.length - wrong.before.length, one = wrong.honest.length - wrong.before.length
      assert.ok(error.startsWith("difference at $/delta/" + (wrote === one ? "0" : "length")), error)
      if (path) assert.ok(error.startsWith("difference at $/delta/" + path), error)
    }
  }
})

test("faults that the text and its marks hide are caught by the change alone", () => {
  for (const [v, at, stage, fault] of [
    [edges, 0, "left:0", "a mark does not end at the edges made before it"], [edges, 1, "right:0", "letters typed and erased leave no trace"],
    [edges, 1, "right:0", "marks left over nothing are dropped"], [quiet, 2, "fresh:fresh:0", "a mark covered by a later one is dropped"],
    [mixed, 0, "left:0", "a mark begins at a letter that the group erased"], [mixed, 0, "left:0", "deletions are written last"],
    [mixed, 1, "right:0", "equal neighbors become one mark"], [mixed, 1, "right:0", "only the net result is written"], [mixed, 1, "last:0", "text is written before marks"],
  ]) {
    const { before, group, history } = plan(v)[at].find(step => step.stage === stage), actor = actorsOf(v)[at === 1 ? 1 : 0]
    const wrong = wrongWriters[fault][0](before, { actor }, group)
    assert.notEqual(name(wrong), name(history), fault)
    assert.ok(looksLike(wrong, history), fault)
  }
})

// Faulty readers. Exports stay right, so only the two formatting reports can
// expose those that show a mark wrongly.
const changeOf = (history, { id }) => history.find(tx => tx.actor === actorOf(id) && tx.start <= counter(id) && counter(id) < tx.start + tx.ops.length)
for (const [fault, covers, later] of [
  ["only the first mark of a change is shown", history => mark => changeOf(history, mark).ops.find(op => op.action === "markBegin").id === mark.id],
  ["only a change that is one mark shows it", history => mark => changeOf(history, mark).ops.length === 2],
  ["a mark does not cover text of its own change", history => (mark, letter) => changeOf(history, mark) !== changeOf(history, letter)],
  ["the first of two marks in a change wins", () => undefined, history => (a, b) => changeOf(history, a) === changeOf(history, b) ? order(b, a) : order(a, b)],
]) for (const field of ["marks", "spans"]) test(`reject ${field} in which ${fault}`, async () => {
  const processes = new Set()
  for (const v of own) for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile, show: history => ({ ...read(history), [field]: look(history, covers(history), later?.(history))[field] }) })
    if (!route.wrong) passed(route)
    else {
      assert.match(caught(route, v).error, new RegExp(`\\$/${field}`))
      processes.add(route.wrong.at)
    }
  }
  assert.ok(processes.size > 1)
})

// The delta is right, but another view of the document is not.
test("reject a document that shows the middle of a group, or exports its parts", async () => {
  for (const v of own) for (const { at, stage, before, group, history } of asked(v).filter(x => x.call.startsWith("edit") && effective(x))) {
    const actor = actorsOf(v)[at === 1 ? 1 : 0], find = name => asked(v).find(x => x.at === at && x.stage === stage.replace(/edit$/, name))
    const views = [before, singles(before, actor, group), ...group.slice(1).map((_, i) => write(before, actor, group.slice(0, i + 1)))].filter(view => name(view) !== name(history))
    for (const view of views) {
      const inspect = find("inspect"), changes = find("changes")
      failedAt(await run(v, writerFor(at), { inject: on(at, inspect.call, () => read(view)) }), "candidate:" + inspect.stage)
      // With the right heads, only the text and its marks can tell, if they do.
      const { state, marks, spans } = read(view), route = await run(v, writerFor(at), { inject: on(at, inspect.call, p => ({ ...p.reply, state, marks, spans })) })
      if (looksLike(view, history)) passed(route)
      else failedAt(route, "candidate:" + inspect.stage)
      const exported = await run(v, writerFor(at), { inject: on(at, changes.call, () => view.map(tx => tx.bytes)) })
      failedAt(exported, "candidate:" + changes.stage)
      assert.match(exported.result.error, /^difference at \$\/changes/)
    }
  }
})

// Readers that refuse a change they should accept.
const erases = (history, id) => history.some(tx => tx.ops.some(op => op.action === "del" && op.elem === id))
const shares = tx => tx.deps.length && tx.ops.some(op => op.action === "markBegin") && tx.ops.length > 2
for (const [fault, refuses, places] of [
  ["a mark shares its change with anything else", shares, [["edges", "rust", "joined:apply"], ["edges", "candidate", "joined:apply"], ["quiet", "rust", "joined:apply"]]],
  ["a change edits text that the same change typed", tx => tx.ops.some(({ action, elem }) => action === "del" && tx.ops.some(op => op.id === elem)),
    [["edges", "candidate", "joined:apply"], ["quiet", "rust", "joined:apply"]]],
  ["an edge follows a letter that is gone by the end of its change", tx => tx.ops.some(({ action, elem }) => action.startsWith("mark") && erases([tx], elem)),
    [["edges", "candidate", "joined:apply"]]],
  ["an edge follows a letter that its reader has erased", (tx, before) => tx.ops.some(({ action, elem }) => action.startsWith("mark") && erases(before, elem)),
    [["mixed", "candidate", "joined:apply"]]],
  ["it has more operations than a request has edits", ({ deps, ops }) => deps.length && ops.length > 16, [["long-input", "candidate", "import"], ["long-input", "rust", "import"]]],
]) test(`reject a reader that refuses a change if ${fault}`, async () => {
  for (const [id, writer, stage] of places) failedAt(await run(named(id), writer, { inject: ({ role, op, data, history }) => {
    if (role !== "candidate" || op !== "apply") return
    const count = history.length - data.length
    if (history.slice(count).some((tx, i) => refuses(tx, history.slice(0, count + i)))) refuse()
  } }), "candidate:" + stage)
})

// Nobody can read the middle of a group, so its size there is no reason to refuse.
test("reject a candidate that limits the display inside a group, when it writes one or receives one", async () => {
  const v = named("hidden-budget"), limit = 131072, [{ before, group, history }] = plan(v)[0].filter(step => step.group)
  const size = history => Object.values(read(history).marks).flat()
    .reduce((n, { start, end, name, value }) => n + (end - start) * (32 + Buffer.byteLength(name) + Buffer.byteLength(value.str ?? "")), 0)
  const staged = group.map((_, i) => size(singles(before, "bb", group.slice(0, i + 1))))
  assert.deepEqual(staged, [65700, 131400, 130816])
  assert.equal(size(history), staged.at(-1))
  const over = (history, tx) => tx.ops.some(({ action }, i) => action !== "markBegin" && size([...history, transaction({ ...tx, ops: tx.ops.slice(0, i + 1) })]) > limit)
  failedAt(await run(v, "candidate", { author: (history, { actor }, group) => {
    if (group.some((_, i) => size(singles(history, actor, group.slice(0, i + 1))) > limit)) refuse()
  } }), "candidate:left:0:edit")
  failedAt(await run(v, "rust", { inject: ({ role, op, data, history }) => {
    if (role !== "candidate" || op !== "apply" || history.length === data.length) return
    const count = history.length - data.length
    if (data.some((_, i) => over(history.slice(0, count + i), history[count + i]))) refuse()
  } }), "candidate:joined:apply")
})

test("reject a group without effect that leaves a trace", async () => {
  for (const label of ["left:0", "next:0", "late:0", "last:0"]) {
    const find = name => asked(quiet).find(({ stage }) => stage === `${label}:${name}`), { at, call, before, history } = find("delta")
    assert.equal(before, history)
    const more = append(history, actorsOf(quiet)[at === 1 ? 1 : 0], []), stray = more.at(-1).bytes
    for (const wrong of [stray, packed(stray), history.at(-1).bytes]) {
      const route = await run(quiet, writerFor(at), { inject: on(at, call, () => [wrong]) })
      failedAt(route, `candidate:${label}:delta`)
      assert.match(route.result.error, /\$\/delta\/length/)
    }
    failedAt(await run(quiet, writerFor(at), { inject: on(at, find("inspect").call, () => read(more)) }), `candidate:${label}:inspect`)
    failedAt(await run(quiet, writerFor(at), { inject: on(at, find("changes").call, p => [...p.reply, stray]) }), `candidate:${label}:changes`)
  }
})

// Another intact change that differs in one row of a group, in any export that
// contains it. Most of these show nothing.
test("each row of a group is compared in every export", async () => {
  const tx = plan(edges)[1].find(({ stage }) => stage === "right:0").history.at(-1), swap = ops => [ops[1], ops[2], ops[0], ops[3]]
  const exports = asked(edges).filter(({ call, before, history }) => /^(delta|changes)/.test(call) && history.includes(tx) && !(call.startsWith("delta") && before.includes(tx)))
  assert.deepEqual([...new Set(exports.map(({ at }) => at))], [0, 1, 2])
  for (const change of [ops => ops.with(1, { ...ops[1], expand: false }), ops => ops.with(2, { ...ops[2], expand: false }), ops => ops.with(1, { ...ops[1], name: "c" }),
    ops => ops.with(1, { ...ops[1], value: none }), ops => ops.with(2, { ...ops[2], elem: "2@aa" }), ops => ops.with(0, { ...ops[0], value: str("Y") }), swap, ops => ops.slice(0, 3)]) {
    const wrong = transaction({ ...tx, ops: change(tx.ops) })
    assert.notEqual(wrong.hash, tx.hash)
    for (const { at, call, stage } of exports) {
      const route = await run(edges, writerFor(at), { inject: on(at, call, p => p.reply.map(hex => canonical(hex) === tx.bytes ? packed(wrong.bytes) : hex)) })
      failedAt(route, "candidate:" + stage)
      assert.ok(delivered(route).every(hex => canonical(hex) !== wrong.bytes))
    }
  }
})

test("a missing, extra or damaged change is not passed on, and a fault is blamed on its role", async () => {
  for (const { at, call, stage } of asked(edges).filter(x => x.call.startsWith("changes") || x.call.startsWith("delta") && effective(x))) {
    for (const mutate of [() => [], list => list.slice(0, -1), list => [...list, packed(list.at(-1))], list => list.with(-1, list.at(-1).slice(0, -2)),
      list => list.with(-1, list.at(-1) + "00"), list => list.with(-1, list.at(-1).slice(0, 8) + "00000000" + list.at(-1).slice(16))]) for (const writer of writers) {
      let wrong
      const route = await run(edges, writer, { inject: on(at, call, p => wrong = mutate(p.reply)) })
      failedAt(route, `${writerFor(at) === writer ? "candidate" : "rust"}:${stage}`)
      assert.ok(route.processes.flatMap(p => p.deliveries).every(data => data !== wrong))
      assert.equal(route.processes[at].calls.at(-1)[1], wrong)
    }
  }
})

test("a refused group fails, a broken peer does not, and a group gets one null", async () => {
  for (const { at, call, stage, group } of asked(edges).filter(x => x.call.startsWith("edit"))) {
    failedAt(await run(edges, writerFor(at), { inject: on(at, call, () => refuse()) }), "candidate:" + stage)
    failedAt(await run(edges, writerFor(at), { inject: on(at, call, () => refuse({})) }), "candidate:" + stage, "infrastructure-error")
    for (const reply of [[], group.map(() => null)]) failedAt(await run(edges, writerFor(at), { inject: on(at, call, () => reply) }), "candidate:" + stage)
  }
})

const without = list => list.map(c => list.filter(x => x !== c)), partial = without(core)
const ineligible = [[], ...without(narrow), ...partial, narrow.with(3, "root-text-mark-groups@2"), narrow.with(3, "root-text-groups@1"),
  ["root-text-splices@1", "root-text-groups@1", "root-text-mark-groups@1"], [...core.slice(1), "root-text-mark-groups@1"]]
test("each process must offer the profile that was scheduled", async () => {
  const offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const caps of [core, ...ineligible]) {
    for (const writer of writers) failedAt(await run(edges, writer, offer("candidate", caps)), "candidate:hello")
    // The same product can answer differently when it is opened again.
    failedAt(await run(edges, "candidate", offer("candidate", caps, 2)), "candidate:fresh:hello")
  }
  for (const caps of [narrow, ...ineligible]) {
    failedAt(await run(edges, "candidate", offer("rust", caps)), "rust:hello")
    failedAt(await run(edges, "candidate", { profile: "core", ...offer("candidate", caps) }), "candidate:hello")
  }
  for (const caps of partial) passed(await run(edges, "candidate", offer("candidate", [...caps, ...narrow])))
  for (const more of [narrow, ...without(narrow)]) passed(await run(edges, "candidate", { profile: "core", ...offer("candidate", [...core, ...more]) }))
  // Groups add to what a writer of single edits is asked, and take nothing away.
  assert.equal(markWriteProfile(narrow), "mark-writes")
})

const hello = (capabilities, version = "1") => JSON.stringify({ ok: { protocol: 2, version, capabilities } })
const answering = (...args) => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(...args))})); process.stdin.resume()`] })
test("an incomplete profile is unsupported and passes nothing", async () => {
  for (const capabilities of ineligible) {
    const report = await markGroups("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["mark-groups", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await markGroups("control", answering(narrow, "2"), 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
})

test("the command never passes a writer of single edits and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "mark-groups-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 3)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "mark-groups", ...args], { encoding: "utf8", maxBuffer: 2 ** 26, cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "mark-groups", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, clone(markedGroupInputs(7)))
    assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex"))
    for (const args of [[], ["edges", ...common], [...common, "--count", "2"], [...common, "--seed", "-1"]]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
      assert.ok(refused.stderr)
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

// Real processes, each replaying one recorded conversation and nothing else. One
// may give another raw answer to the request at an index.
const replay = `
  const [hello, scripts, broken, index, raw] = JSON.parse(process.argv[1])
  let live = scripts.map((steps, i) => ({ steps, i })), at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return console.log(hello)
    live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
    if (!live.length) process.exit(3)
    if (live[0].i === broken && at === index) return process.stdout.write(raw)
    console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
  }).on("close", () => { process.exitCode = live.some(({ steps }) => steps.length === at) ? 0 : 4 })`
test("real processes get the same conversation, and a malformed reply to a group fails where it is given", async () => {
  for (const writer of writers) {
    const recorded = await run(edges, writer)
    passed(recorded)
    const live = (broken, index, raw) => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken]), index, raw])] }
      }
      return markGroupRoute({ candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "mark-groups" }, edges, "fork", writer, writer === "rust" ? "candidate" : "rust")
    }
    assert.deepEqual(await live(), recorded.result)
    const line = ok => JSON.stringify({ ok }) + "\n"
    for (const [at, label] of [[0, "left:0"], [1, "last:0"]]) {
      const list = requests(edges, at), [edit, delta, inspect] = ["edit", "delta", "inspect"].map(name => list.findIndex(({ stage }) => stage === `${label}:${name}`))
      const [good, seen] = [delta, inspect].map(i => recorded.processes[at].calls[i][1]), [path] = Object.keys(seen.marks), [first, ...rest] = seen.marks[path]
      for (const [index, raw, reason] of [
        // One reply for each edit rather than one for the group.
        [edit, line(null) + line(null), /extra stdout/], [edit, line([null, null]), /invalid reply/], [edit, "null\n", /invalid reply/],
        [edit, '{"error":"out of range"}\n', /request rejected/],
        [delta, line(null), /invalid reply/], [delta, line(good[0]), /invalid reply/], [delta, line([good]), /invalid reply/], [delta, line([null]), /invalid reply/],
        // A mark without an end, or with a bare value.
        [inspect, line({ ...seen, marks: { [path]: [{ ...first, end: undefined }, ...rest] } }), /invalid reply/],
        [inspect, line({ ...seen, marks: { [path]: [{ ...first, value: true }, ...rest] } }), /invalid reply/],
      ]) {
        const result = await live(at, index + 1, raw)
        failedAt({ result }, `${recorded.processes[at].role}:${list[index].stage}`)
        assert.match(result.error, reason)
      }
    }
  }
})
