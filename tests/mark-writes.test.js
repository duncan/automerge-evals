import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { changeBody } from "../runner/format.js"
import { markWriteRoute, markWrites, markedWriteInputs } from "../runner/mark-writes.js"
import { validate } from "../runner/schema.js"

// What mark and unmark add to the exchange of tests/mark-splices.test.js, which
// has the finer controls of gaps, carriers, budgets and processes.
const core = ["core@1", "text@1", "marks@1", "spans@1", "changes@1", "conflicts@1"]
const narrow = ["root-text-mark-read@1", "root-text-mark-splices@1", "root-text-mark-writes@1"]
const offered = { core, "mark-writes": narrow }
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
// How a product exports a change. Each empty stored block adds five bytes and
// changes nothing, so no two processes need to export the same bytes.
const threshold = hex => hex.length > 512 ? packed(hex) : hex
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

// A change with its operations named outright.
function transaction({ actor, seq, start, deps, ops }) {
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
  }), { actor, seq, start, deps, others })
  return { actor, seq, start, deps, ops, hash: digest(body).toString("hex"), bytes: plain(body) }
}
function append(history, actor, ops) {
  const start = maxOp(history) + 1, seq = history.filter(tx => tx.actor === actor).length + 1
  const named = ops.map((op, i) => ({ id: `${start + i}@${actor}`, pred: [], object: "1@aa", ...op }))
  return [...history, transaction({ actor, seq, start, deps: tips(history), ops: named })]
}

// Every slot of the text, by visiting the tree of insertions from the greatest
// ID down. Written apart from the runner's model. The heads name a history.
const trees = new Map()
function slotsOf(history) {
  const name = tips(history).join()
  if (!trees.has(name)) {
    const ops = history.flatMap(tx => tx.ops), gone = new Set(ops.filter(op => op.action === "del").map(op => op.elem))
    const children = Map.groupBy(ops.filter(op => op.action !== "makeText" && op.action !== "del"), op => op.elem)
    const slots = [], open = []
    const visit = elem => open.push(...(children.get(elem) ?? []).sort(order))
    for (visit("_head"); open.length; visit(slots.at(-1).id)) slots.push(open.pop())
    trees.set(name, slots.map(op => ({ ...op, letter: op.action === "insert", shown: op.action === "insert" && !gone.has(op.id),
      mark: op.action === "markEnd" ? `${counter(op.id) - 1}@${actorOf(op.id)}` : op.id })))
  }
  return trees.get(name)
}

// The pinned gap. Follow the last begin that expands or end that does not, unless
// it is within a mark that is passed over: one that expands at its begin and has
// both edges in the gap. A mark that begins in one passed over, and ends after
// it, is not passed over itself. Each fault is a plausible other choice.
function gap(history, index, fault) {
  const slots = slotsOf(history), shown = slots.filter(slot => slot.shown), at = slot => slot ? slots.indexOf(slot) : -1
  const edges = slots.slice(at(shown[index - 1]) + 1, index < shown.length ? at(shown[index]) : slots.length).filter(slot => !slot.letter)
  const whole = edges.flatMap((slot, i) => {
    const end = edges.findLastIndex(other => other.mark === slot.mark)
    return slot.action === "markBegin" && slot.expand && end > i ? [[i, end]] : []
  })
  const passed = ([from, to]) => !whole.some(other => other[0] < from && from < other[1] && other[1] < to && passed(other))
  const closed = fault === "marks over nothing are entered" ? [] : whole.filter(passed)
  const stops = edges.filter((slot, i) => slot.expand === (slot.action === "markBegin") && !closed.some(([from, to]) => from <= i && i <= to))
  return (fault === "the letter before" ? undefined : fault === "the last edge of any kind" ? edges.at(-1) : stops.at(-1))?.id ?? shown[index - 1]?.id ?? "_head"
}

// A mark is a pair, and both edges take their places in the text before it.
function write(history, actor, [action, [key], from, to, ...rest], fault) {
  assert.equal(key, history[0].ops[0].key)
  const shown = slotsOf(history).filter(slot => slot.shown), own = i => `${maxOp(history) + 1 + i}@${actor}`
  if (action === "splice") {
    const [text] = rest
    assert.ok(from >= 0 && to >= 0 && from + to <= shown.length)
    const ops = [...[...text].map((str, i) => ({ action: "insert", elem: i ? own(i - 1) : gap(history, from), value: { str } })),
      ...shown.slice(from, from + to).map(({ id }) => ({ action: "del", elem: id, pred: [id] }))]
    return ops.length ? append(history, actor, ops) : history
  }
  assert.ok(["mark", "unmark"].includes(action) && from >= 0 && from <= to && to <= shown.length)
  let [name, value, flag] = action === "mark" ? rest : [rest[0], { null: null }, rest[1]], empty = from === to
  let before = flag === "before" || flag === "both", after = flag === "after" || flag === "both"
  if (fault === "offsets count code units") {
    const text = shown.map(slot => slot.value.str).join("");
    [from, to] = [from, to].map(at => [...text.slice(0, at)].length)
  }
  if (empty && fault !== "every empty range is written" && (!before && !after || fault === "no empty range is written")) return history
  const over = shown.slice(from, to).map(({ id }) => covering(history, id).get(name) ?? { null: null })
  if (fault === "a mark that changes nothing shown is not written" && over.every(old => same(old, value))) return history
  if (fault === "names are normalized") name = name.normalize("NFC")
  if (fault === "a removal is a mark of false" && action === "unmark") value = { bool: false }
  if (fault === "the word true is a boolean" && value.str === "true") value = { bool: true }
  if (fault === "the flags are swapped") [before, after] = [after, before]
  if (fault === "a removal never expands" && action === "unmark") before = after = false
  return append(history, actor, [
    { action: "markBegin", elem: gap(history, from, fault), name, value, expand: before },
    { action: "markEnd", elem: empty && fault !== "an empty range ends at its gap" ? own(0) : gap(history, to, fault), expand: after },
  ])
}

// The values that one letter shows, by asking which marks lie around it. A fault
// leaves marks out, or decides between two of one name.
function covering(history, id, covers = () => true, later = order) {
  const slots = slotsOf(history), place = new Map(slots.map((slot, i) => [slot.id, i])), at = place.get(id)
  return new Map(slots.filter(slot => slot.action === "markBegin" && place.get(slot.id) < at && at < place.get(`${counter(slot.id) + 1}@${actorOf(slot.id)}`) && covers(slot))
    .sort(later).map(({ name, value }) => [name, value]))
}
function read(history, covers, later) {
  const [text] = history[0].ops, ranges = [], runs = []
  let before
  for (const [at, slot] of slotsOf(history).filter(slot => slot.shown).entries()) {
    const shown = Object.fromEntries([...covering(history, slot.id, covers, later)].filter(([, value]) => !same(value, { null: null })).sort(([a], [b]) => a < b ? -1 : 1))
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
// Plain text, and [text|name,name=value] for what is marked.
const spell = ({ spans }) => (Object.values(spans)[0] ?? []).map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks)
  .map(([name, value]) => name + (value.bool ? "" : "=" + JSON.stringify(Object.values(value)[0]))).join()}]` : text).join("")

// Vectors worked by hand. Every edge in a base is given with its anchor, so that
// no writer here or in the runner chooses it. Letters are numbered from 2.
const yes = { bool: true }, str = s => ({ str: s })
const mark = (start, end, name, expand, value = yes) => ["mark", start, end, name, value, expand]
const unmark = (start, end, name, expand) => ["unmark", start, end, name, expand]
const splice = (index, count, insert) => ["splice", index, count, insert]
function vector(id, key, text, marks, steps, actors = {}) {
  const on = ([action, ...rest]) => [action, [key], ...rest]
  let base = append([], "aa", [{ action: "makeText", object: "_root", key },
    ...[...text].map((str, i) => ({ action: "insert", elem: i ? `${i + 1}@aa` : "_head", value: { str } }))])
  for (const [from, to, name, before, after] of marks) {
    base = append(base, "aa", [{ action: "markBegin", elem: from, name, value: yes, expand: before }, { action: "markEnd", elem: to, expand: after }])
  }
  const { left, right, ...single } = steps
  return { id, ...actors, base, input: base.map(tx => threshold(tx.bytes)), left: left.map(on), right: right.map(on),
    ...Object.fromEntries(Object.entries(single).map(([label, edit]) => [label, on(edit)])) }
}

// p begins and ends at edges that new ones follow. next repeats q with other
// edges, late removes what never was from no text at all, and last finds only the
// end of a removal after the last letter.
const edges = vector("edges", "t", "abc", [["2@aa", "3@aa", "p", true, false]], {
  left: [mark(1, 2, "q", "after"), unmark(0, 3, "p", "none")], right: [mark(2, 2, "r", "both", str("u")), splice(2, 0, "x")],
  next: mark(1, 3, "q", "none"), late: unmark(0, 0, "z", "before"), last: mark(0, 4, "w", "before"), fresh: unmark(1, 3, "q", "after"),
})
// p begins, then q, then p ends and q ends. After left deletes those letters, new
// edges follow the end of q, and later the end of a mark that right made there.
const many = "\u00e9".repeat(128)
const hidden = vector("hidden", "a~", "\u{1f4a1}e\u0301x", [["2@aa", "4@aa", "p", true, false], ["3@aa", "5@aa", "q", true, false]], {
  left: [splice(1, 3, ""), mark(0, 1, "\u00e9", "none", str("true"))],
  right: [mark(1, 3, "e\u0301", "both", { bool: false }), unmark(2, 4, "p", "after")],
  next: mark(1, 1, "b", "before"), late: splice(0, 1, "L"), last: mark(0, 1, many, "after", str("")), fresh: mark(1, 1, "z", "after", str("\u{1f4a1}")),
})
// Equal counters, and one actor is a prefix of the other. Removals hide the marks
// of both, and the resumed writer marks again inside them.
const rivals = vector("rivals", "t", "xyz", [], {
  left: [mark(0, 2, "b", "after", str("1"))], right: [mark(1, 3, "b", "before", str("2"))],
  next: splice(2, 0, "N"), late: unmark(2, 3, "b", "before"), last: unmark(0, 4, "b", "both"), fresh: mark(1, 3, "b", "none"),
}, { leftActor: "bb00", rightActor: "bb" })
// Six requests have no effect, half of them with two heads before them. The two
// changes show nothing either.
const quiet = vector("quiet", "t", "xy", [["_head", "2@aa", "m", true, false]], {
  left: [mark(0, 0, "m", "none"), mark(1, 1, "m", "after")], right: [unmark(2, 2, "n", "none"), unmark(0, 2, "n", "both")],
  next: unmark(1, 1, "m", "none"), late: mark(0, 0, "n", "none"), last: splice(1, 0, ""), fresh: mark(2, 2, "m", "none"),
})
const own = [edges, hidden, rivals, quiet]
const scheduled = markedWriteInputs(42), all = [...own, ...scheduled]
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]

// Each process's history at each step, derived here rather than taken from a route.
const plans = new Map()
function plan(v) {
  if (plans.has(v)) return plans.get(v)
  const [aa, bb] = actorsOf(v), end = steps => [].concat(steps).at(-1).history
  const author = (label, from, actor, edits) => edits.reduce((steps, edit, i) => {
    const before = steps.at(-1)?.history ?? from
    return [...steps, { stage: `${label}:${i}`, edit, before, history: write(before, actor, edit) }]
  }, [])
  const receive = (stage, before, other) => ({ stage, before, history: merge(before, other) })
  const base = receive("base", [], v.base), left = author("left", v.base, aa, v.left), right = author("right", v.base, bb, v.right)
  const joined = receive("joined", end(left), end(right)), next = author("next", end(joined), aa, [v.next])
  const late = author("late", end(right), bb, [v.late]), met = receive("joined", end(late), end(next)), last = author("last", end(met), bb, [v.last])
  const seenLate = receive("late", end(next), end(late)), seenLast = receive("last", end(seenLate), end(last))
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

// Live synthetic processes, which share only what one exported and the route
// delivered. Each chooses its own anchors and reads its own history. Faults
// replace a reply (inject), the change made of an edit (author) or the report
// (show). The first wrong reply of the candidate is noted.
async function run(v, writer, { profile = "mark-writes", pack = threshold, inject = () => {}, author = () => {}, show = () => {}, offers = () => {} } = {}) {
  const processes = [], known = new Map(v.base.map(tx => [tx.bytes, tx])), seen = {}
  async function session(role, visit) {
    const counts = {}, process = { role, at: processes.length, calls: [], reads: [], exports: {}, deliveries: [] }
    processes.push(process)
    let history, before, wrong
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
        assert.equal(request.do.length, 1)
        before = history
        const honest = write(history, process.actor, request.do[0])
        history = (role === "candidate" && author(before, process, request.do[0])) || honest
        if (tips(history).join() !== tips(honest).join()) {
          const [a, b] = [read(history), read(honest)]
          wrong = { at: process.at, call: `delta ${(counts.delta ?? 0) + 1}`, alike: same([a.state, a.marks, a.spans], [b.state, b.marks, b.spans]) }
        }
        for (const tx of history.slice(before.length)) known.set(tx.bytes, tx)
      } else if (op === "inspect") {
        const honest = read(history)
        process.reads.push(spell(honest))
        reply = (role === "candidate" && show(history, process)) || honest
        if (!same(reply, honest)) wrong = { at: process.at, call: `inspect ${(counts.inspect ?? 0) + 1}` }
      } else if (op === "changes") {
        if (since.length) {
          assert.deepEqual(since, tips(before))
          name = "delta"
        }
        reply = history.slice(since.length ? before.length : 0).map(tx => pack(tx.bytes, process))
      } else assert.equal(op, "reset")
      seen.wrong ??= wrong
      counts[name] = (counts[name] ?? 0) + 1
      const call = `${name} ${counts[name]}`
      reply = inject({ role, at: process.at, call, op, data, reply, history }) ?? clone(reply)
      if (op === "changes") process.exports[call] = reply
      process.calls.push([request, reply])
      return reply
    } })
  }
  const result = await markWriteRoute({ candidate: "candidate", rust: "rust", profile }, v, "fork", writer, writer === "rust" ? "candidate" : "rust", session)
  return { processes, result, known, wrong: seen.wrong }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], `${r.id}: ${r.error}`)
// Which role writes, so that the candidate is the process at an index.
const writerFor = at => at === 1 ? "rust" : "candidate"
const on = (at, call, f) => p => p.at === at && p.call === call ? f(p) : undefined

test("the scheduled edits are single marks, removals and splices, and the runner frames long changes", () => {
  assert.equal(new Set(scheduled.map(v => v.id)).size, scheduled.length)
  assert.deepEqual(markedWriteInputs(42), scheduled)
  const kinds = new Set()
  for (const v of scheduled) {
    assert.deepEqual(v.input.map(canonical), v.base.map(tx => tx.bytes), v.id)
    assert.deepEqual(v.input.map(typeOf), v.base.map(tx => tx.bytes.length > 512 ? 2 : 1), v.id)
    for (const { edit, before, history } of plan(v).flat().filter(step => step.edit)) {
      validate("request", { op: "edit", doc: "a", do: [edit] })
      kinds.add(`${edit[0]} ${edit[0] !== "splice" && edit[2] === edit[3] ? "over nothing" : ""} ${effective({ before, history })}`)
    }
  }
  for (const kind of ["mark  true", "unmark  true", "splice  true"]) assert.ok(kinds.has(kind), kind)
  for (const effect of [true, false]) assert.ok(["mark", "unmark"].some(kind => kinds.has(`${kind} over nothing ${effect}`)), `over nothing ${effect}`)
})

// Worked by hand: what each process shows, and every change as its begins and
// ends, the letters it inserts, each with the slot it follows, and its deletions.
for (const [v, shown, changes] of [
  [edges, [
    ["a[b|p]c", "a[b|p,q]c", "a[b|q]c", "a[bx|q]c", "a[bx|q]c", "a[bx|q]c", "[a|w][bx|q,w][c|w]", "[abxc|w]"],
    ["a[b|p]c", "a[b|p]c", "a[b|p]xc", "a[b|p]xc", "a[bx|q]c", "[a|w][bx|q,w][c|w]", "[abxc|w]"],
    ["[a|w][bx|q,w][c|w]", "[abxc|w]"],
  ], {
    left: [["5@aa [q", "6@aa ]+"], ["_head [p", "4@aa ]"]], right: [["6@aa [r+", "7@bc ]+"], ["6@aa x"]], next: [["5@aa [q", "9@bc ]"]],
    late: [["_head [z+", "10@bc ]"]], last: [["_head [w+", "10@bb ]"]], fresh: [["5@aa [q", "12@bb ]+"]],
  }],
  [hidden, [
    ["\u{1f4a1}[e|p][\u0301|p,q][x|q]", "\u{1f4a1}", '[\u{1f4a1}|\u00e9="true"]', '[\u{1f4a1}|\u00e9="true"]', '[\u{1f4a1}|\u00e9="true"]', "L", `[L|${many}=""]`, `[L|${many}=""]`],
    ["\u{1f4a1}[e|p][\u0301|p,q][x|q]", "\u{1f4a1}[e|e\u0301=false,p][\u0301|e\u0301=false,p,q][x|q]", "\u{1f4a1}[e|e\u0301=false,p][\u0301|e\u0301=false,q][x|q]",
      "L[e|e\u0301=false,p][\u0301|e\u0301=false,q][x|q]", "L", `[L|${many}=""]`, `[L|${many}=""]`],
    [`[L|${many}=""]`, `[L|${many}=""]`],
  ], {
    left: [["-3@aa", "-4@aa", "-5@aa"], ["_head [\u00e9", "9@aa ]"]], right: [["6@aa [e\u0301+", "7@aa ]+"], ["8@aa [p", "9@aa ]+"]], next: [["14@bb [b+", "15@bb ]"]],
    late: [["_head L", "-2@aa"]], last: [[`_head [${many}`, "14@bb ]+"]], fresh: [["14@bb [z", "19@bb ]+"]],
  }],
  [rivals, [
    ["xyz", '[xy|b="1"]z', '[xy|b="1"][z|b="2"]', '[xyN|b="1"][z|b="2"]', '[xyN|b="1"]z', "xyNz", "x[yN|b]z"],
    ["xyz", 'x[yz|b="2"]', 'x[y|b="2"]z', '[xyN|b="1"]z', "xyNz", "x[yN|b]z"],
    ["xyNz", "x[yN|b]z"],
  ], {
    left: [["_head [b", "3@aa ]+"]], right: [["2@aa [b+", "4@aa ]"]], next: [["3@aa N"]],
    late: [["3@aa [b+", "6@bb ]"]], last: [["_head [b+", "8@bb ]+"]], fresh: [["5@bb [b", "7@bb ]"]],
  }],
  [quiet, [Array(8).fill("[x|m]y"), Array(7).fill("[x|m]y"), Array(2).fill("[x|m]y")], {
    left: [["5@aa [m", "6@bb ]+"]], right: [["4@aa [n+", "3@aa ]+"]], next: [], late: [], last: [], fresh: [],
  }],
]) test(`hand-worked pairs and what they show: ${v.id}`, async () => {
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

test("both roles and profiles follow the schedule, and every delivery is exactly what was exported", async () => {
  for (const v of all) for (const writer of writers) for (const profile of profiles) for (const pack of [distinct, threshold]) {
    const route = await run(v, writer, { profile, pack }), { processes: [a, b, c], processes, result: r } = route
    passed(route)
    const reader = writer === "rust" ? "candidate" : "rust", [aa, bb] = actorsOf(v)
    assert.deepEqual([r.id, r.writer, r.reader], [v.id, writer, reader])
    assert.deepEqual(processes.map(p => [p.role, p.actor]), [[writer, aa], [reader, bb], [writer, aa]])
    for (const [at, { calls }] of processes.entries()) {
      // Each edit is asked for alone, and even those without effect.
      assert.deepEqual(calls.filter(([q]) => q.op === "edit").map(([q]) => q.do), [[...v.left, v.next], [...v.right, v.late, v.last], [v.fresh]][at].map(edit => [edit]))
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
    if (pack === distinct) assert.ok([...left, ...right, ...r.handover].every(hex => typeOf(hex) === 2))
  }
})

test("the resumed writer continues its own sequence from the heads that it was handed", async () => {
  for (const v of own) for (const writer of writers) {
    const { result, known } = await run(v, writer), handed = result.handover.map(hex => known.get(canonical(hex)))
    for (const tx of result.fresh.map(hex => known.get(canonical(hex)))) {
      assert.deepEqual([tx.actor, tx.seq, tx.start, tx.deps], [actorsOf(v)[0], handed.filter(({ actor }) => actor === tx.actor).length + 1, maxOp(handed) + 1, tips(handed)])
    }
  }
  const { start, seq } = plan(edges)[2].at(-1).history.at(-1)
  assert.deepEqual([start, seq], [15, 4])
  // Another actor, or its first change again.
  for (const author of [(history, edit) => write(history, "bc", edit), (history, edit) => {
    const tx = write(history, "bb", edit).at(-1)
    return [...history, transaction({ ...tx, seq: 1 })]
  }]) failedAt(await run(edges, "candidate", { author: (history, { at }, edit) => at === 2 && author(history, edit) }), "candidate:fresh:fresh:0:delta")
})

// A writer with one wrong rule fails at its first wrong change, whichever process
// makes it, and even where the text looks right. Only those marked false always
// show something else at once.
const wrongWriters = {
  "every empty range is written": true, "no empty range is written": true, "an empty range ends at its gap": true,
  "a mark that changes nothing shown is not written": true, "a removal is a mark of false": true, "a removal never expands": true, "the flags are swapped": true,
  "the letter before": true, "the last edge of any kind": true, "marks over nothing are entered": true,
  "offsets count code units": false, "names are normalized": false, "the word true is a boolean": false,
}
async function exposed(faults, vectors = all) {
  const caught = { own: 0, alike: 0, processes: new Set() }
  for (const v of vectors) for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile, ...faults }), { wrong, processes } = route
    if (!wrong) {
      passed(route)
      continue
    }
    const all = requests(v, wrong.at), index = all.findIndex(({ call }) => call === wrong.call)
    failedAt(route, "candidate:" + all[index].stage)
    // The change is not passed on, nor is anything else asked of its author.
    const { calls } = processes[wrong.at]
    assert.equal(calls.length, index + 1)
    if (calls.at(-1)[0].op === "changes") assert.ok(processes.flatMap(p => p.deliveries.flat()).every(hex => !calls.at(-1)[1].includes(hex)))
    if (own.includes(v)) caught.own++
    if (own.includes(v) && wrong.alike) caught.alike++
    caught.processes.add(wrong.at)
  }
  return caught
}
for (const [fault, alike] of Object.entries(wrongWriters)) test(`reject a mark for which the rule is: ${fault}`, async () => {
  const caught = await exposed({ author: (history, { actor }, edit) => write(history, actor, edit, fault) })
  assert.ok(caught.own, fault)
  assert.equal(caught.alike > 0, alike, fault)
})

// Exports stay right, so only the two formatting reports can expose these.
const newest = (a, b) => order(b, a)
for (const [name, covers, later] of [
  ["a live mark is not shown", p => slot => actorOf(slot.id) !== p.actor || same(slot.value, { null: null })],
  ["a live removal is ignored", p => slot => actorOf(slot.id) !== p.actor || !same(slot.value, { null: null })],
  ["a delivered mark is not shown", p => slot => ["aa", p.actor].includes(actorOf(slot.id))],
  ["the oldest mark wins", () => undefined, newest],
]) for (const field of ["marks", "spans"]) test(`reject ${field} in which ${name}`, async () => {
  const caught = await exposed({ show: (history, p) => ({ ...read(history), [field]: read(history, covers(p), later)[field] }) }, own)
  assert.ok(caught.own)
  assert.ok(caught.processes.size > 1)
})

test("reject a request without effect that leaves a trace", async () => {
  for (const label of ["left:0", "right:0", "next:0", "late:0", "last:0", "fresh:fresh:0"]) {
    const named = name => asked(quiet).find(({ stage }) => stage === `${label}:${name}`), { at, call, before, history } = named("delta")
    assert.equal(before, history)
    const more = append(history, actorsOf(quiet)[at === 1 ? 1 : 0], []), stray = more.at(-1).bytes
    for (const wrong of [stray, packed(stray), quiet.base.at(-1).bytes]) {
      failedAt(await run(quiet, writerFor(at), { inject: on(at, call, () => [wrong]) }), `candidate:${label}:delta`)
    }
    // The delta is empty as it should be, but the document has changed.
    failedAt(await run(quiet, writerFor(at), { inject: on(at, named("inspect").call, () => read(more)) }), `candidate:${label}:inspect`)
    failedAt(await run(quiet, writerFor(at), { inject: on(at, named("changes").call, p => [...p.reply, stray]) }), `candidate:${label}:changes`)
  }
})

// Another intact change that differs in one detail of a pair, in any export that
// contains it. Nothing that the text shows gives it away.
test("each detail of a pair that shows nothing is compared in every export", async () => {
  const tx = plan(edges)[1].find(({ stage }) => stage === "late:0").history.at(-1)
  for (const [i, change] of [
    [0, { name: "y" }], [0, { value: { bool: false } }], [0, { expand: false }], [0, { elem: "2@aa" }], [1, { expand: true }], [1, { elem: "_head" }],
  ]) {
    const wrong = transaction({ ...tx, ops: tx.ops.map((op, j) => i === j ? { ...op, ...change } : op) })
    assert.notEqual(wrong.hash, tx.hash)
    const exports = asked(edges).filter(({ call, before, history }) => /^(delta|changes)/.test(call) && history.includes(tx) && !(call.startsWith("delta") && before.includes(tx)))
    assert.deepEqual([...new Set(exports.map(({ at }) => at))], [0, 1, 2])
    for (const { at, call, stage } of exports) for (const form of [wrong.bytes, packed(wrong.bytes)]) {
      const route = await run(edges, writerFor(at), { inject: on(at, call, p => p.reply.map(hex => canonical(hex) === tx.bytes ? form : hex)) })
      failedAt(route, "candidate:" + stage)
      assert.ok(route.processes.flatMap(p => p.deliveries.flat()).every(hex => hex !== form))
    }
  }
})

test("a missing, extra or damaged change is not passed on, and a fault is blamed on its role", async () => {
  for (const { at, call, stage } of asked(edges).filter(x => x.call.startsWith("changes") || x.call.startsWith("delta") && effective(x))) {
    for (const mutate of [() => [], list => list.slice(0, -1), list => [...list, packed(list.at(-1))], list => list.with(-1, list.at(-1).slice(0, -2))]) for (const writer of writers) {
      let wrong
      const route = await run(edges, writer, { inject: on(at, call, p => wrong = mutate(p.reply)) })
      failedAt(route, `${writerFor(at) === writer ? "candidate" : "rust"}:${stage}`)
      assert.ok(route.processes.flatMap(p => p.deliveries).every(data => data !== wrong))
    }
  }
})

test("a refused edit fails, a broken peer does not, and an edit must answer null", async () => {
  for (const { at, call, stage } of asked(edges).filter(x => x.call.startsWith("edit"))) {
    for (const [properties, status] of [[{ status: "failed" }, "failed"], [{}, "infrastructure-error"]]) {
      failedAt(await run(edges, writerFor(at), { inject: on(at, call, () => { throw Object.assign(Error("edit: request rejected"), properties) }) }), "candidate:" + stage, status)
    }
    failedAt(await run(edges, writerFor(at), { inject: on(at, call, () => []) }), "candidate:" + stage)
  }
})

// Only the general profile admits split ranges from the candidate.
test("the narrow profile is read as reported, and the general one in normal form", async () => {
  const split = { show: history => {
    const honest = read(history)
    return { ...honest, marks: Object.fromEntries(Object.entries(honest.marks).map(([path, list]) => [path, list.flatMap(m =>
      Array.from({ length: m.end - m.start }, (_, i) => ({ ...m, start: m.start + i, end: m.start + i + 1 })))])) }
  } }
  for (const writer of writers) {
    passed(await run(edges, writer, { profile: "core", ...split }))
    const route = await run(edges, writer, split)
    assert.equal(route.result.status, "failed")
    assert.match(route.result.error, /\$\/marks/)
  }
})

const without = list => list.map(c => list.filter(x => x !== c)), partial = without(core)
const ineligible = [[], ...without(narrow), ...partial, narrow.with(2, "root-text-mark-writes@2"), [...narrow.slice(0, 2), "root-text-mark-documents@1"],
  ["root-text-splices@1", "root-text-mark-read@1", "root-text-mark-writes@1"]]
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
})

const answering = (capabilities, version = "1") => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(JSON.stringify({ ok: { protocol: 2, version, capabilities } }))})); process.stdin.resume()`] })
test("an incomplete profile is unsupported and passes nothing", async () => {
  for (const capabilities of ineligible) {
    const report = await markWrites("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["mark-writes", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await markWrites("control", answering(narrow, "2"), 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
})

test("the command never passes a splice writer and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "mark-writes-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 2)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "mark-writes", ...args], { encoding: "utf8", maxBuffer: 2 ** 26, cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "mark-writes", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, clone(markedWriteInputs(7)))
    assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex"))
    for (const args of [[], [...common, "--count", "2"], [...common, "--seed", "-1"]]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})
