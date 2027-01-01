import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join as path } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { changeBody } from "../runner/format.js"
import { markRead, markReadRoute } from "../runner/mark-read.js"
import { markVectors } from "../runner/mark-vectors.js"
import { validate } from "../runner/schema.js"

const core = ["core@1", "text@1", "marks@1", "spans@1", "changes@1", "conflicts@1"]
const narrow = ["root-text-mark-read@1"]
const offered = { core, "mark-read": narrow }
const orders = ["forward", "reverse"], profiles = ["core", "mark-read"]
const clone = value => JSON.parse(JSON.stringify(value))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Framing and compression written here, not taken from the runner.
function leb(n) {
  const out = []
  for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128)
  return Buffer.from([...out, n])
}
const sha = (type, data) => createHash("sha256").update(Buffer.concat([Buffer.from([type]), leb(data.length), data])).digest()
const frame = (type, data, checksum) =>
  Buffer.concat([Buffer.from("856f4a83", "hex"), checksum, Buffer.from([type]), leb(data.length), data]).toString("hex")
const sum = body => sha(1, body).subarray(0, 4)
const plain = body => frame(1, body, sum(body))
const packed = body => frame(2, deflateRawSync(body), sum(body))
const typeOf = hex => parseInt(hex.slice(16, 18), 16)
function expand(hex) {
  const all = Buffer.from(hex, "hex")
  let at = 9, n = 0, scale = 1
  for (; all[at] > 127; at++, scale *= 128) n += (all[at] - 128) * scale
  n += all[at++] * scale
  assert.equal(all.length, at + n)
  const body = typeOf(hex) === 2 ? inflateRawSync(all.subarray(at)) : all.subarray(at)
  assert.equal(hex.slice(8, 16), sum(body).toString("hex"))
  return body
}
const canonical = hex => plain(expand(hex))

const counter = id => Number(id.split("@")[0]), actorOf = id => id.split("@")[1]
const ends = tx => tx.start + tx.ops.length - 1
// The changes at these heads and everything before them.
function past(history, heads) {
  const seen = new Set(heads), pending = [...heads]
  for (const head of pending) for (const dep of history.find(({ hash }) => hash === head).deps) if (!seen.has(dep)) seen.add(dep), pending.push(dep)
  return seen
}
const tips = history => history.filter(tx => !history.some(({ deps }) => deps.includes(tx.hash))).map(tx => tx.hash).sort()

// These histories name each operation and anchor outright. No model decides
// where a mark or a letter goes, so the tests do not depend on any writer.
function transaction({ actor, seq, start, deps, ops }) {
  const named = ops.flatMap(op => [op.object, op.elem, ...op.pred]).filter(id => id.includes("@")).map(actorOf)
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
  return { actor, seq, start, deps, ops, hash: sha(1, body).toString("hex"), bytes: plain(body) }
}
function write(history, actor, [action, ...args]) {
  const start = Math.max(0, ...history.map(ends)) + 1, ops = [], object = history[0]?.ops[0].id
  const add = op => {
    const id = `${start + ops.length}@${actor}`
    ops.push({ id, pred: [], ...op })
    return id
  }
  const type = (object, elem, text) => {
    for (const str of text) elem = add({ action: "insert", object, elem, value: { str } })
  }
  if (action === "text") type(add({ action: "makeText", object: "_root", elem: "_head", key: args[0] }), "_head", args[1])
  if (action === "type") type(object, ...args)
  if (action === "del") for (const id of args) add({ action: "del", object, elem: id, pred: [id] })
  if (action === "mark") {
    const [from, to, name, value, before = false, after = false] = args
    const begin = add({ action: "markBegin", object, elem: from, name, value, expand: before })
    add({ action: "markEnd", object, elem: to ?? begin, expand: after })
  }
  const seq = history.filter(tx => tx.actor === actor).length + 1
  return [...history, transaction({ actor, seq, start, deps: tips(history), ops })]
}
const writeAll = (history, actor, ...edits) => edits.reduce((h, edit) => write(h, actor, edit), history)
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]

const yes = { bool: true }, no = { bool: false }, none = { null: null }, str = s => ({ str: s })
const nfc = "\u00e9", nfd = "e\u0301"

// Equal-looking names and keys, and marks that cross beside an astral scalar.
const names = { id: "names", key: `a/~${nfd}`, history: writeAll([], "aa", ["text", `a/~${nfd}`, `x💡${nfd}y`],
  ["mark", "2@aa", "4@aa", nfc, str(nfd)], ["mark", "3@aa", "6@aa", nfd, str(nfc), true, true]),
text: `x💡${nfd}y`, marks: [[nfc, 1, 3, str(nfd)], [nfd, 2, 5, str(nfc)]],
spans: [["x"], ["💡", { [nfc]: str(nfd) }], ["e", { [nfc]: str(nfd), [nfd]: str(nfc) }], ["\u0301y", { [nfd]: str(nfc) }]] }

// Four marks with one name. Counters 9 and 11 compare as numbers before actors do.
const winners = (() => {
  const base = write([], "aa", ["text", "t", "abcdefg"])
  const left = write(base, "bb", ["mark", "_head", "4@aa", "m", yes]), right = write(base, "bc", ["mark", "2@aa", "8@aa", "m", no])
  const late = write(left, "aa", ["mark", "_head", "3@aa", "m", str("late")])
  const removed = write(join(left, right), "cc", ["mark", "3@aa", "4@aa", "m", none])
  return { id: "winners", key: "t", history: join(left, right, late, removed), text: "abcdefg",
    marks: [["m", 0, 2, str("late")], ["m", 3, 7, no]], spans: [["ab", { m: str("late") }], ["c"], ["defg", { m: no }]] }
})()

// Neither edge expands, yet Y and W lie between the two. Later letters follow
// the edges themselves, and the letter that anchors the end is deleted.
const edges = (() => {
  const base = write([], "aa", ["text", "t", "ab"])
  const marked = write(base, "bb", ["mark", "2@aa", "3@aa", "m", yes])
  const greater = writeAll(base, "bc", ["type", "2@aa", "X"], ["type", "3@aa", "W"])
  const lesser = write(base, "ab", ["type", "2@aa", "Y"]), other = write(base, "bd", ["type", "3@aa", "Z"])
  const all = join(marked, greater, lesser, other)
  return { id: "edges", key: "t", history: join(all, writeAll(all, "cc", ["type", "4@bb", "1"], ["type", "5@bb", "2"], ["del", "3@aa"])),
    text: "aX1YW2Z", marks: [["m", 2, 5, yes]], spans: [["aX"], ["1YW", { m: yes }], ["2Z"]] }
})()

// A removal hides what lies beneath it. False and the empty string do not.
// Marks over nothing, or over a deleted letter only, are not reported.
const values = { id: "values", key: "__proto__", history: writeAll([], "aa", ["text", "__proto__", "abcde"],
  ["mark", "_head", "5@aa", "__proto__", yes], ["mark", "2@aa", "3@aa", "__proto__", none], ["mark", "3@aa", "4@aa", "__proto__", no],
  ["mark", "4@aa", "5@aa", "__proto__", str("")], ["mark", "5@aa", "6@aa", "gone", yes], ["del", "6@aa"], ["mark", "2@aa", null, "void", yes, true, true]),
text: "abcd", marks: [["__proto__", 0, 1, yes], ["__proto__", 2, 3, no], ["__proto__", 3, 4, str("")]],
spans: [["a", { ["__proto__"]: yes }], ["b"], ["c", { ["__proto__"]: no }], ["d", { ["__proto__"]: str("") }]] }

// Runs join once x is gone, whichever marks they come from, but only for the
// same name and value and not over a gap. An inner mark's end leaves the outer.
const seams = { id: "seams", key: "t", history: writeAll([], "aa", ["text", "t", "abxcd"],
  ["mark", "_head", "3@aa", "m", str("M")], ["mark", "4@aa", "6@aa", "m", str("M")], ["mark", "2@aa", "5@aa", "n", yes],
  ["mark", "_head", "2@aa", "g", yes], ["mark", "4@aa", "5@aa", "g", yes], ["mark", "_head", "6@aa", "o", str("outer")],
  ["mark", "2@aa", "3@aa", "o", str("inner")], ["del", "4@aa"]),
text: "abcd", marks: [["m", 0, 4, str("M")], ["n", 1, 3, yes], ["g", 0, 1, yes], ["g", 2, 3, yes],
  ["o", 0, 1, str("outer")], ["o", 1, 2, str("inner")], ["o", 2, 4, str("outer")]],
spans: [["a", { m: str("M"), g: yes, o: str("outer") }], ["b", { m: str("M"), n: yes, o: str("inner") }],
  ["c", { m: str("M"), n: yes, g: yes, o: str("outer") }], ["d", { m: str("M"), o: str("outer") }]] }

// The only letter is marked and deleted at once. A deleted letter still anchors
// both the mark's end and what is typed there afterwards. A second mark then
// continues the first.
const emptied = (() => {
  const base = write([], "aa", ["text", "t", "x"])
  const both = join(write(base, "bb", ["mark", "_head", "2@aa", "m", yes]), write(base, "aa", ["del", "2@aa"]))
  return { id: "emptied", key: "t", history: writeAll(both, "bc", ["type", "2@aa", "y💡"], ["type", "4@bb", "zZ"], ["mark", "6@bc", "7@bc", "m", yes]),
    text: "y💡zZ", marks: [["m", 0, 3, yes]], spans: [["y💡z", { m: yes }], ["Z"]] }
})()
const own = [names, winners, edges, values, seams, emptied]
const scheduled = markVectors(42)

// A reader written apart from the model. Visit the tree of insertions by
// descending ID. A mark covers the letters between the places of its two ends.
// Each option breaks one rule.
function read(history, fault = "") {
  const ops = history.flatMap(tx => tx.ops), [text] = ops
  const gone = new Set(ops.filter(op => op.action === "del").flatMap(op => op.pred))
  const inserts = new Map(ops.filter(op => op.elem && !["makeText", "del"].includes(op.action)).map(op => [op.id, op]))
  const byActor = (a, b) => Buffer.compare(Buffer.from(actorOf(a), "hex"), Buffer.from(actorOf(b), "hex"))
  const order = (a, b) => counter(a) - counter(b) || byActor(a, b)
  const parent = ({ elem }) => {
    while (fault === "edges anchor nothing" && inserts.get(elem)?.action.startsWith("mark")) elem = inserts.get(elem).elem
    return elem
  }
  const children = Map.groupBy(inserts.values(), parent)
  const sorted = id => (children.get(id) ?? []).sort((a, b) => order(a.id, b.id))
  const slots = [], stack = sorted("_head")
  while (stack.length) {
    const op = stack.pop()
    slots.push(op)
    for (const child of sorted(op.id)) {
      if (!(fault === "edges at deleted letters are lost" && gone.has(op.id) && child.action !== "insert")) stack.push(child)
    }
  }
  const place = new Map(slots.map(({ id }, i) => [id, i]))
  let marks = slots.filter(op => op.action === "markBegin").map(op => {
    const end = inserts.get(`${counter(op.id) + 1}@${actorOf(op.id)}`)
    const mark = { ...op, from: place.get(op.id), to: place.get(end.id) ?? slots.length }
    if (fault === "ranges run between anchors") Object.assign(mark, { from: place.get(op.elem) ?? -1, to: end.elem === op.id ? mark.from : place.get(end.elem) + 1 })
    if (fault === "only letters that the author saw are marked") {
      const tx = history.find(({ ops }) => ops.some(({ id }) => id === op.id)), seen = past(history, [tx.hash])
      mark.seen = new Set(history.filter(({ hash }) => seen.has(hash)).flatMap(({ ops }) => ops.map(({ id }) => id)))
    }
    if (fault === "names are normalized") mark.name = op.name.normalize("NFC")
    if (fault === "strings are normalized" && op.value.str) mark.value = str(op.value.str.normalize("NFC"))
    if (fault === "strings are booleans" && op.value.bool) mark.value = str("true")
    return mark
  })
  if (fault === "an end closes by name") {
    const open = []
    for (const [i, slot] of slots.entries()) {
      const begun = marks.find(({ id }) => id === slot.id)
      if (begun) open.push(Object.assign(begun, { to: slots.length }))
      else if (slot.action === "markEnd") {
        const { name } = marks.find(({ id }) => id === `${counter(slot.id) - 1}@${actorOf(slot.id)}`)
        const at = open.findLastIndex(mark => mark.name === name)
        if (at >= 0) open.splice(at, 1)[0].to = i
      }
    }
  }
  if (fault === "a removal reveals older marks") marks = marks.filter(({ value }) => !same(value, none))
  const received = new Map(ops.map(({ id }, i) => [id, i]))
  const rank = {
    "actors come before counters": (a, b) => byActor(a.id, b.id) || counter(a.id) - counter(b.id),
    "counters compare as text": (a, b) => a.id < b.id ? -1 : 1,
    "the oldest mark wins": (a, b) => order(b.id, a.id),
    "the mark that begins last wins": (a, b) => a.from - b.from,
    "the mark received last wins": (a, b) => received.get(a.id) - received.get(b.id),
    "the first actor wins a tie": (a, b) => counter(a.id) - counter(b.id) || byActor(b.id, a.id),
  }[fault] ?? ((a, b) => order(a.id, b.id))
  const hidden = ({ value }) => same(value, none) && fault !== "a removal is shown" ||
    fault === "false removes" && value.bool === false || fault === "an empty string removes" && value.str === ""
  // One entry for each letter, with the marks it shows.
  const letters = []
  for (const [i, { id, action, value }] of slots.entries()) {
    if (action !== "insert" || gone.has(id) && fault !== "deleted letters count") continue
    const shown = new Map()
    for (const mark of marks.filter(({ from, to, seen }) => from < i && i < to && (seen?.has(id) ?? true)).sort(rank)) shown.set(mark.name, mark)
    for (const [name, mark] of shown) if (hidden(mark)) shown.delete(name)
    letters.push({ letter: value.str, width: fault === "offsets count code units" ? value.str.length : 1, shown })
  }
  const ranges = [], runs = []
  let at = 0
  for (const [i, { letter, width, shown }] of letters.entries()) {
    const plainly = list => Object.fromEntries([...list].map(([name, { value }]) => [name, value]).sort(([a], [b]) => a < b ? -1 : 1))
    const before = letters[i - 1]?.shown ?? new Map(), values = plainly(shown), whole = i && same(plainly(before), values)
    for (const [name, { id, value }] of shown) {
      const last = ranges.findLast(r => r.name === name && same(r.value, value))
      const split = fault === "runs split where another mark begins" ? !whole : fault === "every letter is a run" ||
        fault === "runs split where the operation changes" && before.get(name)?.id !== id
      if (last && !split && (last.end === at || fault === "runs join over gaps")) last.end = at + width
      else ranges.push({ name, start: at, end: at + width, value })
    }
    const apart = fault === "every letter is a run" || fault === "runs split where the operation changes" &&
      !same([...before.values()].map(x => x.id).sort(), [...shown.values()].map(x => x.id).sort())
    if (whole && !apart) runs.at(-1).text += letter
    else runs.push({ text: letter, ...(shown.size && { marks: values }) })
    at += width
  }
  const pointer = "/" + text.key.replaceAll("~", "~0").replaceAll("/", "~1")
  const report = list => list.length ? { [pointer]: list } : {}
  return {
    state: { [text.key]: { text: slots.filter(op => op.action === "insert" && !gone.has(op.id)).map(op => op.value.str).join("") } },
    objects: { [pointer]: text.id }, conflicts: {}, heads: tips(history),
    graph: Object.fromEntries(history.map(tx => [tx.hash, tx.deps])), actors: Object.fromEntries(history.map(tx => [tx.hash, tx.actor])),
    marks: report(ranges), spans: report(runs),
  }
}

// A synthetic process. It knows only what was delivered, and its own reading.
async function run(v, order = "forward", { profile = "mark-read", offers, pack = hex => hex, show = h => read(h), inject = () => {} } = {}) {
  const known = new Map(v.history.map(tx => [tx.bytes, tx])), calls = [], counts = {}, deliveries = [], cuts = []
  let history, opened = 0
  async function session(adapter, visit) {
    assert.equal(adapter, "candidate")
    opened++
    return visit({ capabilities: offers ?? offered[profile], call: async request => {
      const { op, doc, data, since } = request
      let reply = null, name = op
      assert.equal(doc, op === "reset" ? undefined : "a")
      if (op === "create") history = []
      else if (op === "apply") {
        deliveries.push(data)
        for (const hex of data) {
          const tx = known.get(canonical(hex))
          assert.ok(tx && !history.includes(tx), "delivered an unknown change, or one twice")
          assert.ok(tx.deps.every(dep => history.some(({ hash }) => hash === dep)), "delivered a change before its dependency")
          history = [...history, tx]
        }
        cuts.push(history)
      } else if (op === "inspect") reply = clone(show(history))
      else if (op === "changes") {
        const seen = past(history, since)
        reply = history.filter(({ hash }) => !seen.has(hash)).map(tx => pack(tx.bytes))
      } else assert.equal(op, "reset")
      counts[name] = (counts[name] ?? 0) + 1
      reply = inject({ op, call: `${name} ${counts[name]}`, reply, history }) ?? reply
      calls.push([request, reply])
      return reply
    } })
  }
  const result = await markReadRoute("candidate", v, order, profile, session)
  return { result, calls, deliveries, cuts, opened }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.order} ${r.step} ${r.stage}: ${r.error}`)
function failed({ result: r }, step, reason, status = "failed") {
  assert.deepEqual([r.status, r.step], [status, step], `${r.id} ${r.order} ${r.stage}: ${r.error}`)
  assert.match(r.error, reason)
  assert.ok(!Object.hasOwn(r, "heads"))
}
const on = (call, f) => p => p.call === call ? f(p) : undefined
// What an export or a read at a step is called. The last export is for the end.
const inspection = step => `inspect ${step}`, full = step => `changes ${2 * step - 1}`, delta = step => `changes ${2 * step}`

test("hand-worked displays: final ranges and spans", () => {
  for (const { id, key, history, text, marks, spans } of own) {
    const { state, ...seen } = read(history), [pointer] = Object.keys(seen.objects)
    assert.deepEqual(state, { [key]: { text } }, id)
    const sort = list => list.sort((a, b) => same(a, b) ? 0 : JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
    assert.deepEqual(sort(seen.marks[pointer].map(m => [m.name, m.start, m.end, m.value])), sort(marks.slice()), id)
    assert.deepEqual(seen.spans[pointer].map(s => s.marks ? [s.text, s.marks] : [s.text]), spans, id)
  }
})

test("one fresh process reads every cut of every history in two orders", async () => {
  assert.ok(scheduled.length)
  assert.equal(new Set(scheduled.map(v => v.id)).size, scheduled.length)
  assert.deepEqual(markVectors(42), scheduled)
  for (const v of [...own, ...scheduled]) for (const order of orders) for (const profile of profiles) {
    const before = clone(v), route = await run(v, order, { profile }), { result, calls, deliveries, cuts, opened } = route
    passed(route)
    assert.deepEqual(clone(v), before)
    const n = v.history.length, heads = tips(v.history)
    assert.deepEqual(result, { id: v.id, order, status: "passed", step: n, heads })
    assert.equal(opened, 1)
    const expected = [{ op: "reset" }, { op: "create", doc: "a", actor: "ffff" }]
    for (const [i, cut] of cuts.entries()) {
      expected.push({ op: "apply", doc: "a", data: deliveries[i] }, { op: "inspect", doc: "a" },
        { op: "changes", doc: "a", since: [] }, { op: "changes", doc: "a", since: i ? tips(cuts[i - 1]) : [] })
      validate("observation", read(cut))
    }
    assert.deepEqual(calls.map(([request]) => request), [...expected, { op: "changes", doc: "a", since: heads }])
    // First or last in the schedule among those whose dependencies are there.
    const left = [...v.history], given = new Set()
    for (const [i, data] of deliveries.entries()) {
      const ready = left.filter(tx => tx.deps.every(dep => given.has(dep))), tx = ready.at(order === "forward" ? 0 : -1)
      left.splice(left.indexOf(tx), 1)
      given.add(tx.hash)
      assert.deepEqual(data.map(canonical), [tx.bytes])
      assert.equal(typeOf(data[0]), order === "reverse" && i % 2 ? 2 : 1)
    }
  }
})

test("either carrier and any dependency order may be exported", async () => {
  for (const v of [...own, ...scheduled]) for (const order of orders) passed(await run(v, order, { pack: hex => packed(expand(hex)) }))
  const other = (await run(edges, "reverse")).cuts.at(-1).map(tx => tx.bytes), n = other.length
  assert.notDeepEqual(other, edges.history.map(tx => tx.bytes))
  passed(await run(edges, "forward", { inject: on(full(n), () => other) }))
})

// Each fault reads the operations by one wrong rule. Ranges and spans are judged
// apart, so a reader with only one of them right fails at the first wrong cut.
const either = ["marks", "spans"]
const faults = [
  ...["actors come before counters", "counters compare as text", "the oldest mark wins", "the mark that begins last wins",
    "the mark received last wins", "the first actor wins a tie", "an end closes by name", "a removal reveals older marks", "false removes",
    "an empty string removes", "strings are booleans", "names are normalized", "strings are normalized", "edges anchor nothing",
    "edges at deleted letters are lost", "ranges run between anchors", "only letters that the author saw are marked", "deleted letters count",
  ].map(name => [name, either, profiles]),
  ...["offsets count code units", "runs join over gaps"].map(name => [name, ["marks"], profiles]),
  // The general protocol lets a reader do these.
  ["a removal is shown", either, ["mark-read"]], ["every letter is a run", either, ["mark-read"]],
  ["runs split where the operation changes", either, ["mark-read"]], ["runs split where another mark begins", ["marks"], ["mark-read"]],
]
const differs = (a, b, field) => {
  const list = o => Object.entries(o[field]).map(([p, items]) => [p, field === "marks" ? items.map(x => JSON.stringify(x)).sort() : items])
  return !same(list(a), list(b))
}
for (const [name, fields, strict] of faults) for (const field of fields) test(`reject ${field} in which ${name}`, async () => {
  const caught = { own: 0, scheduled: 0 }
  for (const [kind, vectors] of Object.entries({ own, scheduled })) for (const v of vectors) for (const order of orders) {
    const show = h => ({ ...read(h), [field]: read(h, name)[field] })
    const { cuts } = await run(v, order), wrong = 1 + cuts.findIndex(cut => differs(read(cut), show(cut), field))
    for (const profile of profiles) {
      const route = await run(v, order, { profile, show })
      if (!wrong || !strict.includes(profile)) {
        passed(route)
        continue
      }
      failed(route, wrong, new RegExp(`\\$/${field}`))
      assert.equal(route.calls.at(-1)[0].op, "inspect")
      caught[kind]++
    }
  }
  assert.ok(caught.own && caught.scheduled, JSON.stringify(caught))
})

test("the order in which ranges are listed does not matter", async () => {
  for (const v of own) for (const profile of profiles) passed(await run(v, "reverse", { profile, show: h => {
    const seen = read(h)
    return { ...seen, marks: Object.fromEntries(Object.entries(seen.marks).map(([p, list]) => [p, list.toReversed()])) }
  } }))
})

// Reports at the end of a history, with everything else right.
const change = (field, f) => ({ reply }) => {
  const [pointer] = Object.keys(reply.objects)
  return { ...reply, [field]: f(reply[field], pointer, reply) }
}
const add = mark => change("marks", (x, p) => ({ ...x, [p]: [...x[p], mark] }))
const after = names.history.length
const at = names.history.at(-1).hash
async function reject(faults, v, profiles) {
  for (const [name, fault, reason] of faults) for (const profile of profiles) await test(`${profile}: ${name}`, async () => {
    for (const order of orders) failed(await run(v, order, { profile, inject: on(inspection(v.history.length), p => fault(p)) }), v.history.length, reason)
  })
}
test("both reports are required, exact and for this text", async () => {
  const without = field => ({ reply: { [field]: _, ...rest } }) => rest
  await reject([
    ["no ranges", without("marks"), /\$\/marks/],
    ["no spans", without("spans"), /\$\/spans/],
    ["empty ranges", change("marks", () => ({})), /\$\/marks/],
    ["empty spans", change("spans", () => ({})), /\$\/spans/],
    ["ranges for an unescaped path", change("marks", (x, p) => ({ ["/" + names.key]: x[p] })), /\$\/marks/],
    ["spans for an unescaped path", change("spans", (x, p) => ({ ["/" + names.key]: x[p] })), /\$\/spans/],
    ["ranges for an equivalent path", change("marks", (x, p) => ({ [p.normalize("NFC")]: x[p] })), /\$\/marks/],
    ["spans for an equivalent path", change("spans", (x, p) => ({ [p.normalize("NFC")]: x[p] })), /\$\/spans/],
    ["ranges for another object too", change("marks", x => ({ ...x, "/other": [{ name: "m", start: 0, end: 1, value: yes }] })), /\$\/marks/],
    ["spans for another object too", change("spans", x => ({ ...x, "/other": [{ text: "x" }] })), /\$\/spans/],
    ["a range twice", change("marks", (x, p) => ({ [p]: [...x[p], x[p][0]] })), /\$\/marks/],
    ["a range missing", change("marks", (x, p) => ({ [p]: x[p].slice(1) })), /\$\/marks/],
    ["a range with another name", add({ name: "other", start: 0, end: 1, value: yes }), /\$\/marks/],
    ["an accent missing from a span", change("spans", (x, p) => ({ [p]: x[p].map(s => ({ ...s, text: s.text.replace("\u0301", "") })) })), /\$\/spans/],
    ["a span missing", change("spans", (x, p) => ({ [p]: x[p].slice(0, -1) })), /\$\/spans/],
    ["a block", change("spans", (x, p) => ({ [p]: [...x[p], { block: {} }] })), /\$\/spans/],
    ["an empty span", change("spans", (x, p) => ({ [p]: [...x[p], { text: "", marks: { m: yes } }] })), /\$\/spans/],
    ["the two names exchanged in ranges", change("marks", (x, p) => ({ [p]: x[p].map(m => ({ ...m, name: m.name === nfc ? nfd : nfc })) })), /\$\/marks/],
    ["the two names exchanged in spans", change("spans", (x, p) => ({ [p]: x[p].map(({ text, marks }) => ({ text, ...(marks && { marks: Object.fromEntries(Object.entries(marks).map(([k, v]) => [k === nfc ? nfd : nfc, v])) }) })) })), /\$\/spans/],
    // Neither report excuses what the text checks already cover.
    ["an equivalent key", change("state", x => ({ [names.key.normalize("NFC")]: x[names.key] })), /\$\/state/],
    ["normalized text", change("state", x => ({ [names.key]: { text: x[names.key].text.normalize("NFC") } })), /\$\/state/],
    ["another object ID", change("objects", (x, p) => ({ [p]: "1@bb" })), /\$\/objects/],
    ["a conflict", change("conflicts", (x, p) => ({ [p]: { "1@aa": { text: "" }, "7@aa": { text: "" } } })), /\$\/conflicts/],
    ["a head missing", change("heads", () => []), /\$\/heads/],
    ["a dependency missing", change("graph", x => ({ ...x, [at]: [] })), /\$\/graph/],
    ["another actor", change("actors", x => ({ ...x, [at]: "bb" })), /\$\/actors/],
  ], names, profiles)
})

test("only the general protocol admits split runs and removals, within the text", async () => {
  const length = 5, outside = [[length, length + 1], [length + 1, length + 1], [3, 2], [0, length + 1]]
  const admitted = [
    ["a split range", change("marks", (x, p) => ({ [p]: x[p].flatMap(m => [{ ...m, end: m.start + 1 }, { ...m, start: m.start + 1 }]) })), /\$\/marks/],
    ["a removal range", add({ name: "m", start: 0, end: length, value: none }), /\$\/marks/],
    ["a removal in a span", change("spans", (x, p) => ({ [p]: x[p].map(s => ({ ...s, marks: { ...s.marks, m: none } })) })), /\$\/spans/],
    ["a split span", change("spans", (x, p) => ({ [p]: [...x[p].slice(0, -1), ...[...x[p].at(-1).text].map(text => ({ ...x[p].at(-1), text }))] })), /\$\/spans/],
  ]
  await reject(admitted, names, ["mark-read"])
  for (const [, fault] of admitted) for (const order of orders) passed(await run(names, order, { profile: "core", inject: on(inspection(after), fault) }))
  await reject([
    ...outside.flatMap(([start, end]) => [yes, none].map(value => [`a range from ${start} to ${end}`, add({ name: "m", start, end, value }), /\$\/marks/])),
    ["ranges that overlap", change("marks", (x, p) => ({ [p]: x[p].flatMap(m => [{ ...m, end: m.end - 1 }, { ...m, end: m.end }]) })), /\$\/marks/],
    ["a split value", change("marks", (x, p) => ({ [p]: x[p].flatMap(m => [{ ...m, end: m.start + 1 }, { ...m, start: m.start + 1, value: yes }]) })), /\$\/marks/],
    ["removals elsewhere", change("marks", x => ({ ...x, "/other": [{ name: "m", start: 0, end: 1, value: none }] })), /\$\/marks/],
  ], names, profiles)
})

test("an emptied text has neither ranges nor spans", async () => {
  const { cuts } = await run(emptied), step = 1 + cuts.findIndex(cut => read(cut).state.t.text === "")
  assert.ok(step)
  assert.deepEqual([read(cuts[step - 1]).marks, read(cuts[step - 1]).spans], [{}, {}])
  for (const profile of profiles) for (const [fault, reason] of [
    [{ marks: { "/t": [{ name: "m", start: 0, end: 1, value: yes }] } }, /\$\/marks/], [{ spans: { "/t": [{ text: "x" }] } }, /\$\/spans/],
    [{ state: {}, objects: {} }, /\$\/(state|objects)/],
    ...either.map(field => [{ [field]: undefined }, new RegExp(`\\$/${field}`)]),
  ]) failed(await run(emptied, "forward", { profile, inject: on(inspection(step), p => clone({ ...p.reply, ...fault })) }), step, reason)
})

test("metadata and conflict values may be left out, but not be wrong", async () => {
  const about = history => Object.fromEntries(history.map(({ hash }) => [hash, { time: "0" }]))
  for (const profile of profiles) {
    for (const order of orders) passed(await run(edges, order, { profile, show: h => ({ ...read(h), metadata: about(h), conflictValues: {} }) }))
    for (const [fault, reason] of [
      [h => ({ metadata: { ...about(h), [at]: { time: "1" } } }), /\$\/metadata/], [h => ({ metadata: { ...about(h), [at]: { time: "0", message: "" } } }), /\$\/metadata/],
      [h => ({ metadata: { ...about(h), [at]: { time: "0", author: "aa" } } }), /\$\/metadata/], [h => ({ metadata: about(h.slice(1)) }), /\$\/metadata/],
      [() => ({ metadata: {} }), /\$\/metadata/], [() => ({ conflictValues: { "/t": [yes, no] } }), /\$\/conflictValues/],
      [() => ({ extra: {} }), /\$\/extra/],
    ]) failed(await run(names, "forward", { profile, inject: on(inspection(after), p => ({ ...p.reply, ...fault(p.history) })) }), after, reason)
  }
})

// Changes that show exactly the same as the right one, and are not it.
test("an export must hold what was delivered even where nothing shows the difference", async () => {
  const altered = (v, i, f) => {
    const tx = v.history[i], ops = clone(tx.ops)
    f(ops)
    const wrong = transaction({ ...tx, ops }), rename = x => JSON.parse(JSON.stringify(x).replaceAll(tx.hash, wrong.hash))
    assert.notEqual(wrong.bytes, tx.bytes)
    // Later changes name the right one, so compare the display alone.
    const shown = h => [read(h).state, read(h).marks, read(h).spans], swapped = v.history.slice(0, i + 1).with(i, rename(wrong))
    assert.deepEqual(shown(swapped), shown(v.history.slice(0, i + 1)))
    return wrong.bytes
  }
  const gone = values.history.findIndex(tx => tx.ops[0].name === "void")
  for (const [v, i, f] of [
    [names, 1, ops => { ops[0].expand = true }], [names, 1, ops => { ops[1].expand = true }], [names, 2, ops => { ops[0].expand = false }],
    [values, gone, ops => { ops[0].value = none }], [values, gone, ops => { ops[0].name = "other" }], [values, gone, ops => { ops[0].elem = "3@aa" }],
  ]) {
    const wrong = altered(v, i, f)
    // Each history here is linear, so a change arrives in its own step.
    for (const order of orders) for (const call of [full(i + 1), delta(i + 1)]) for (const form of [wrong, packed(expand(wrong))]) {
      const route = await run(v, order, { inject: on(call, p => p.reply.with(-1, form)) })
      failed(route, i + 1, /\$\/changes/)
      assert.equal(route.calls.at(-1)[1].at(-1), form)
    }
  }
})

// No export may be short, long, repeated, out of order or damaged, at any step.
const broken = [
  ["nothing", () => []], ["the last change missing", list => list.slice(0, -1)], ["the last change twice", list => [...list, list.at(-1)]],
  ["both forms of a change", list => [...list, packed(expand(list.at(-1)))]],
  ["a wrong checksum", list => list.with(-1, frame(1, expand(list.at(-1)), sum(Buffer.from("other"))))],
  ["a checksum of the compressed form", list => list.with(-1, frame(2, deflateRawSync(expand(list.at(-1))), sha(2, deflateRawSync(expand(list.at(-1)))).subarray(0, 4)))],
  ["a truncated body", list => list.with(-1, frame(2, deflateRawSync(expand(list.at(-1))).subarray(0, -1), sum(expand(list.at(-1)))))],
  ["a document", list => list.with(-1, frame(0, expand(list.at(-1)), sha(0, expand(list.at(-1))).subarray(0, 4)))],
  ["two changes in one entry", list => list.with(-1, list.at(-1) + list.at(-1))],
  ["a change of its own", list => [...list, seams.history[0].bytes]],
]
for (const [name, mutate] of broken) test(`reject an export with ${name}`, async () => {
  for (const order of orders) for (let step = 1; step <= edges.history.length; step++) for (const call of [full(step), delta(step)]) {
    const route = await run(edges, order, { inject: on(call, p => mutate(p.reply)) })
    failed(route, step, /./)
    // Judged as soon as it is there, before anything else is asked.
    const exports = route.calls.filter(([{ op }]) => op === "changes").length
    assert.deepEqual([route.calls.at(-1)[0].op, `changes ${exports}`], ["changes", call])
  }
})
test("a delta holds only what is new, and nothing is new at the end", async () => {
  const n = edges.history.length
  for (const order of orders) {
    for (let step = 2; step <= n; step++) failed(await run(edges, order, { inject: on(delta(step), p => p.history.map(tx => tx.bytes)) }), step, /\$\/changes/)
    for (const wrong of [edges.history.map(tx => tx.bytes), [edges.history[n - 1].bytes], [packed(expand(edges.history[n - 1].bytes))]]) {
      failed(await run(edges, order, { inject: on(`changes ${2 * n + 1}`, () => wrong) }), n, /\$\/changes/)
    }
    const swap = list => [...list.slice(0, -2), list.at(-1), list.at(-2)]
    failed(await run(edges, order, { inject: on(full(n), p => swap(p.reply)) }), n, /\/deps$/)
  }
})

test("a refusal fails, and a broken judge does not count as one", async () => {
  const { calls } = await run(edges), counts = {}
  for (const [{ op }] of calls) {
    const call = `${op} ${counts[op] = (counts[op] ?? 0) + 1}`, step = counts.apply ?? 0
    for (const [properties, status] of [[{ status: "failed" }, "failed"], [{ status: "infrastructure-error" }, "infrastructure-error"], [{}, "infrastructure-error"]]) {
      const route = await run(edges, "forward", { inject: on(call, () => { throw Object.assign(Error("request rejected " + "x".repeat(600)), properties) }) })
      // The step counts deliveries begun, so a refused one is included.
      failed(route, op === "apply" ? counts.apply : step, /^request rejected/, status)
      assert.deepEqual([route.result.stage, route.result.error.length], [op, 512])
    }
    if (["reset", "create", "apply"].includes(op)) failed(await run(edges, "forward", { inject: on(call, () => []) }), step, /^difference/)
  }
})

test("a history that cannot be delivered is not the candidate's failure", async () => {
  for (const order of orders) for (const history of [winners.history.slice(1), [...names.history, names.history[0]]]) {
    const route = await run({ id: "bad", history }, order)
    failed(route, 0, /input/, "infrastructure-error")
    assert.equal(route.opened, 0)
  }
})

const partial = core.map(c => core.filter(x => x !== c))
test("each process must offer the profile that was scheduled", async () => {
  for (const offers of [[], ...partial, ["root-text-splices@1"], ["root-text-mark-read@2"]]) for (const profile of profiles) {
    const route = await run(names, "forward", { profile, offers })
    failed(route, 0, /\$\/profile/)
    assert.equal(route.calls.length, 0)
  }
  failed(await run(names, "forward", { profile: "core", offers: narrow }), 0, /\$\/profile/)
  failed(await run(names, "forward", { profile: "mark-read", offers: core }), 0, /\$\/profile/)
  for (const caps of partial) passed(await run(names, "forward", { offers: [...caps, ...narrow] }))
  passed(await run(names, "forward", { profile: "core", offers: [...core, "binary@1"] }))
})

// A real process, which replays any one of the recorded conversations. A
// broken one ends badly after the last answer.
const replay = `
  const { hello, scripts, broken } = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"))
  let live = scripts.map((steps, i) => ({ steps, i })), at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return console.log(JSON.stringify({ ok: hello }))
    live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
    if (!live.length) process.exit(3)
    console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
  }).on("close", () => { process.exitCode = at > 0 && !live.some(({ steps }) => steps.length === at) ? 4 : live.some(({ i }) => i === broken) && at > 0 ? 1 : 0 })`
async function products(visit) {
  const dir = mkdtempSync(path(tmpdir(), "mark-read-"))
  let n = 0
  try {
    writeFileSync(path(dir, "replay.cjs"), replay)
    return await visit((capabilities, scripts = [], { version = "1", broken } = {}) => {
      const file = path(dir, `${n++}.json`)
      writeFileSync(file, JSON.stringify({ hello: { protocol: 2, version, capabilities }, scripts, broken }))
      return { version: "1", command: [process.execPath, path(dir, "replay.cjs"), file] }
    }, dir)
  } finally {
    rmSync(dir, { recursive: true })
  }
}
const evidence = report => JSON.parse(JSON.stringify(report.evidence.vectors))

test("neither a partial core nor another profile opts in", () => products(async product => {
  for (const capabilities of [[], ["root-text-splices@1", "root-text-documents@1", "mark-read@1"], ...partial]) {
    const report = await markRead("control", product(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["mark-read", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await markRead("control", product(narrow, [], { version: "2" }), 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
}))

test("the suite passes only if every process answers every route and exits cleanly", () => products(async (product, dir) => {
  const recorded = []
  for (const v of scheduled) for (const order of orders) recorded.push(await run(v, order))
  const scripts = recorded.map(({ calls }) => calls), last = scripts.length - 1
  const wrong = scripts.with(last, clone(scripts[last]))
  const shown = wrong[last].findLast(([{ op }]) => op === "inspect")[1]
  const [[pointer, spans]] = Object.entries(shown.spans)
  shown.spans[pointer] = [...spans, { text: "x" }]

  // No reference is configured or asked. The judge compares with the model alone.
  const manifest = path(dir, "versions.json")
  const cli = (adapter, ...args) => {
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: adapter } }))
    return spawnSync(process.execPath, ["runner/cli.js", "mark-read", ...args], { encoding: "utf8", cwd: new URL("..", import.meta.url), maxBuffer: 2 ** 26 })
  }
  const common = ["--adapter", "control", "--manifest", manifest, "--seed", "42", "--json"]
  const { status, stdout, stderr } = cli(product(narrow, scripts), ...common)
  assert.equal(status, 0, stderr)
  const report = JSON.parse(stdout)
  assert.deepEqual([report.suite, report.seed, report.status, report.scheduled, report.passed], ["mark-read", 42, "passed", last + 1, last + 1])
  assert.deepEqual(report.results, recorded.map(({ result }) => result))
  assert.deepEqual(evidence(report), clone(scheduled))
  assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex"))

  // One reads the last text wrongly, and answers the first route well but exits badly.
  const bad = cli(product(narrow, wrong, { broken: 0 }), ...common), faulty = JSON.parse(bad.stdout)
  assert.deepEqual([bad.status, faulty.status, faulty.scheduled, faulty.passed], [1, "failed", last + 1, last - 1])
  assert.equal(faulty.evidenceSha256, report.evidenceSha256)
  for (const [i, result] of faulty.results.entries()) {
    const stage = { 0: "exit", [last]: "inspect" }[i]
    if (stage) assert.deepEqual([result.status, result.stage], ["failed", stage])
    else assert.deepEqual(result, report.results[i])
  }
  assert.equal(cli(product(core.slice(1)), ...common).status, 1)
  assert.equal(cli(product(narrow, [], { version: "2" }), ...common).status, 2)
  for (const args of [[], ["names", ...common], [...common, "--count", "2"], [...common, "--profile", "core"], [...common, "--seed", "-1"],
    ["--adapter", "unknown", "--manifest", manifest]]) {
    const refused = cli(product(narrow), ...args)
    assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
    assert.ok(refused.stderr)
  }
}))
