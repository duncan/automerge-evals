import assert from "node:assert/strict"
import test from "node:test"
import { canonicalMarks, canonicalSpans } from "../runner/evaluate.js"
import { Cursor, inspectFile } from "../runner/format.js"
import { markCut, markEdit } from "../runner/mark-model.js"
import { markVectors } from "./mark-model-inputs.js"
import { textCut, textEdit } from "../runner/text-model.js"
import { textVectors } from "../runner/text-vectors.js"

const yes = { bool: true }, no = { bool: false }, none = { null: null }, str = s => ({ str: s })
const put = (text, key = "t") => ["put", [key], { text }]
const splice = (index, count, insert, key = "t") => ["splice", [key], index, count, insert]
const mark = (start, end, name = "b", value = yes, expand = "none", key = "t") => ["mark", [key], start, end, name, value, expand]
const unmark = (start, end, name = "b", expand = "none") => ["unmark", ["t"], start, end, name, expand]
const author = (history, actor, ...edits) => edits.reduce((h, edit) => markEdit(h, actor, edit), history)
const start = (text, ...edits) => author([], "aa", put(text), ...edits)
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
const observe = history => markCut(history).observation
const expands = ["none", "before", "after", "both"]

// Spans as one line: plain text, and [text|name,name=value] for what is marked.
const spell = spans => spans.map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks)
  .map(([name, v]) => name + (v.bool === true ? "" : "=" + JSON.stringify(Object.values(v)[0]))).join()}]` : text).join("")
const show = history => spell(Object.values(observe(history).spans)[0] ?? [])

const vectors = markVectors(42)
const find = id => vectors.find(v => v.id === id).history

// A second reading that shares no code with the model. Insertions and marks form
// one tree: read a node, then its children from the greatest ID down. Then ask
// for each visible scalar which marks began before it and end after it. Each
// rule can be replaced with a wrong one.
const split = id => [Number(id.split("@")[0]), Buffer.from(id.split("@")[1], "hex")]
const order = (a, b) => {
  const [[m, x], [n, y]] = [split(a.id), split(b.id)]
  return m - n || Buffer.compare(x, y)
}
const rules = {
  siblings: order,
  winner: order,
  beats: () => true,
  covers: (at, begin, end) => begin < at && at < end,
  offset: slots => slots.length,
  equal: value => JSON.stringify(value),
  name: name => name,
  order: slots => slots,
}
function tree(history, rule = rules) {
  const ops = history.flatMap(tx => tx.ops), gone = new Set(ops.filter(op => op.action === "del").map(op => op.elem))
  const nodes = ops.filter(op => !["makeText", "del"].includes(op.action)).map((op, i, all) => ({ ...op, dead: gone.has(op.id), begin: op.action === "markEnd" ? all[i - 1].id : undefined }))
  const children = Map.groupBy(nodes, op => op.elem), slots = []
  const visit = elem => {
    for (const op of (children.get(elem) ?? []).sort((a, b) => rule.siblings(b, a))) {
      slots.push(op)
      visit(op.id)
    }
  }
  visit("_head")
  return rule.order(slots)
}
const scalarsOf = slots => slots.filter(op => op.action === "insert" && !op.dead)

function read(history, rule = rules) {
  const slots = tree(history, rule), marks = [], runs = []
  const pairs = slots.flatMap((op, begin) => op.action !== "markBegin" ? [] :
    [{ ...op, name: rule.name(op.name), begin, end: slots.findIndex(end => end.begin === op.id) }])
  const shown = scalarsOf(slots)
  for (const [i, op] of shown.entries()) {
    const at = slots.indexOf(op), winners = {}
    for (const pair of pairs.filter(p => rule.covers(at, p.begin, p.end, slots, p)).sort(rule.winner)) {
      if (rule.beats(pair, winners[pair.name])) winners[pair.name] = pair
    }
    const own = Object.fromEntries(Object.values(winners).filter(p => p.value.null !== null).map(p => [p.name, p.value]))
    const index = rule.offset(shown.slice(0, i)), end = rule.offset(shown.slice(0, i + 1))
    for (const name of Object.keys(own).sort()) marks.push({ name, start: index, end, value: own[name] })
    runs.push({ text: op.value.str, ...(Object.keys(own).length && { marks: own }) })
  }
  return { marks: joined(marks, rule), spans: joinedSpans(runs, rule) }
}
function joined(marks, rule) {
  const out = []
  for (const mark of marks) {
    const last = out.findLast(m => m.name === mark.name)
    if (last?.end === mark.start && rule.equal(last.value) === rule.equal(mark.value)) last.end = mark.end
    else out.push({ ...mark })
  }
  return out
}
function joinedSpans(runs, rule) {
  const out = [], key = ({ marks = {} }) => JSON.stringify(Object.keys(marks).sort().map(name => [name, rule.equal(marks[name])]))
  for (const run of runs) {
    if (out.length && key(out.at(-1)) === key(run)) out.at(-1).text += run.text
    else out.push({ ...run })
  }
  return out
}
const report = ({ marks, spans, objects }) => {
  const [path] = Object.keys(objects)
  return { marks: marks[path] ?? [], spans: spans[path] ?? [] }
}

// Worked by hand from the edits in mark-model-inputs.js.
const dd = "abcdefghijklmnopqrstuvwxyz".repeat(6)
const expected = {
  plain: "cab",
  overlap: "a[b|b][cde|b,i][f|i]",
  scalars: "\u{1f4a1}\u{1d11e}[e|b]\u0301[\u{1f4a1}|i]z",
  values: 'a|v=false b|v="" c|v d|v="true" e|v="null"'.split(" ").map(s => `[${s}]`).join("") + "f",
  names: "[a|10,\0,a/~b,b,e\u0301,\u00e9,\ufffc][b|B,b ,\u00e9,\ufeffb,\ufffc]",
  nested: '[a|b="old"][b!c|b="new"][de|b="old"]f',
  "equal-nested": '[abcde|b][f|b="x"]',
  crossed: '[a|b="1"][bcde|b="3"][f|b="2"]',
  unmarked: '[a|b][b|b,i][c|i][d|b="x"][ef|b]',
  "unmark-wins": '[a|b]bcd[e|b="x"][f|b]',
  "unmark-loses": '[a|b]b[cde|b="x"][f|b]',
  "equal-counters": '[ab|b="bb"][cdef|b="bc"]',
  "greater-counter": '[abcd|b="bb"][ef|b="bc"]',
  "longer-actor": '[ab|b="bb"][cdef|b="bb00"]',
  "counter-9-10": '[abcd|b="10"][ef|b="9"]g.',
  "many-actors": '[a|b="6"][b|b="7"][c|b="8"][d|b="9"][e|b="10"][f|b="11"]',
  // The author who sees the mark joins it only at an edge that expands.
  "typed-none": "AS[b|b]Ec",
  "typed-before": "A[Sb|b]Ec",
  "typed-after": "AS[bE|b]c",
  "typed-both": "A[SbE|b]c",
  // For one who does not, the setting is irrelevant.
  "beside-none-earlier": "a[Sb|b]Ec",
  "beside-none-later": "aS[bE|b]c",
  "beside-both-earlier": "a[Sb|b]Ec",
  "beside-both-later": "aS[bE|b]c",
  "empty-ranges": "aLRb",
  "empty-text": "x",
  emptied: "[!|b]?",
  "deleted-anchors": "[y|b,i][]|i]",
  "deleted-bold": "a[Zi|b]",
  "size-256": `[a|n="${dd.slice(0, 154)}"]!b`,
  "size-257": `[a|n="${dd.slice(0, 155)}"]!b`,
  longest: `[a|${"\u00e9".repeat(128)}="${"\u{1f4a1}".repeat(64)}"]`,
}

test("hand-worked spans of every fixed vector", () => {
  // Names come in the order of a plain object here: integers, then as inserted.
  for (const [id, line] of Object.entries(expected)) assert.equal(show(find(id)), line, id)
  assert.deepEqual(vectors.map(v => v.id), [...Object.keys(expected), "seeded-42"])
})

// Of the changes whose dependencies have arrived, take the last in the list.
function reverseReady(history) {
  const left = [...history], out = [], seen = new Set()
  while (left.length) {
    const [tx] = left.splice(left.findLastIndex(tx => tx.deps.every(dep => seen.has(dep))), 1)
    seen.add(tx.hash)
    out.push(tx)
  }
  return out
}

test("every prefix in two orders agrees with the tree and is in normal form", () => {
  for (const { id, history } of vectors) {
    for (const list of [history, reverseReady(history)]) for (let n = 0; n <= list.length; n++) {
      const prefix = list.slice(0, n), { marks, spans, ...rest } = observe(prefix), message = `${id}:${n}`
      assert.deepEqual(rest.conflicts, {}, message)
      if (!n) {
        assert.deepEqual(markCut([]), { batch: [], observation: { state: {}, objects: {}, conflicts: {}, heads: [], graph: {}, actors: {}, marks: {}, spans: {} } })
        continue
      }
      const own = report({ marks, spans, ...rest })
      assert.deepEqual(own, read(prefix), message)
      assert.deepEqual(own, { marks: canonicalMarks(own.marks), spans: canonicalSpans(own.spans) }, message)
      assert.equal(own.spans.map(s => s.text).join(""), Object.values(rest.state)[0].text, message)
      for (const part of [marks, spans]) for (const list of Object.values(part)) assert.ok(list.length, message)
    }
    assert.deepEqual(observe(reverseReady(history)), { ...observe(history) }, id)
    assert.notDeepEqual(reverseReady(history), history, id)
  }
})

const falls = (pair, other) => !(pair.value.null === null && other)
for (const [name, rule, ids] of [
  ["the least ID wins", { winner: (a, b) => order(b, a) }, ["nested", "equal-counters", "unmarked"]],
  ["the actor decides before the counter", { winner: (a, b) => Buffer.compare(split(a.id)[1], split(b.id)[1]) || order(a, b) }, ["greater-counter", "unmark-wins", "counter-9-10"]],
  ["counters compare as text", { winner: (a, b) => a.id < b.id ? -1 : 1 }, ["counter-9-10"]],
  ["a longer actor loses", { winner: (a, b) => split(a.id)[0] - split(b.id)[0] || (split(a.id)[1].length < split(b.id)[1].length ? 1 : -1) }, ["longer-actor"]],
  ["an unmark reveals an older mark", { beats: falls }, ["unmarked", "unmark-wins"]],
  ["scalars are ordered by ascending ID", { siblings: (a, b) => order(b, a) }, ["plain", "beside-none-later"]],
  ["marks over deleted text are lost", { covers: (at, begin, end, slots) => rules.covers(at, begin, end) && !slots.slice(begin, end).some(s => s.dead) }, ["emptied", "deleted-anchors", "deleted-bold"]],
  ["marks without their first anchor are lost", { covers: (at, begin, end, slots, { elem }) => rules.covers(at, begin, end) && !slots.find(s => s.id === elem)?.dead }, ["deleted-anchors"]],
  ["ranges count UTF-16", { offset: slots => slots.map(s => s.value.str).join("").length }, ["scalars"]],
  ["ranges count UTF-8", { offset: slots => Buffer.byteLength(slots.map(s => s.value.str).join("")) }, ["scalars"]],
  ["neighbors join whatever their value", { equal: () => "" }, ["values", "nested"]],
  ["strings spell other values", { equal: v => String(Object.values(v)[0]) }, ["values"]],
  ["names are normalized", { name: n => n.normalize("NFC") }, ["names"]],
  ["names are trimmed", { name: n => n.trim() }, ["names"]],
]) test(`a wrong reader is exposed: ${name}`, () => {
  for (const id of ids) assert.notDeepEqual(read(find(id), { ...rules, ...rule }), read(find(id)), id)
})

test("a reader that infers inclusion from expand fails where nobody saw the mark", () => {
  // Same schedule, two settings: what was recorded decides.
  for (const when of ["earlier", "later"]) {
    const [a, b] = ["none", "both"].map(e => find(`beside-${e}-${when}`))
    assert.deepEqual(Object.values(observe(a).spans), Object.values(observe(b).spans))
    assert.notDeepEqual(observe(a).heads, observe(b).heads)
  }
})

test("vectors are small, reproducible and differ only in the seeded history", () => {
  assert.deepEqual(markVectors(42), vectors)
  assert.deepEqual(markVectors(0).slice(0, -1), vectors.slice(0, -1))
  assert.equal(markVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => markVectors(seed), RangeError)
  for (const { id, history } of vectors) {
    assert.ok(history.length <= 24 && history.flatMap(tx => tx.ops).length <= 80, id)
    assert.ok(history.every(tx => tx.bytes.length <= 2048), id)
    const [{ key }] = history[0].ops
    assert.ok(!key.includes("/"), id) // automerge#1740
    for (const { name } of history.flatMap(tx => tx.ops)) assert.ok(name === undefined || name && name !== "__proto__", id)
  }
  for (const size of [256, 257]) assert.ok(find(`size-${size}`).some(tx => tx.bytes.length === 2 * size))
  const lines = new Set()
  for (let seed = 0; seed < 60; seed++) {
    const { history } = markVectors(seed).at(-1)
    assert.deepEqual(report(observe(history)), read(history), seed)
    lines.add(show(history))
  }
  assert.ok(lines.size > 50)
})

// The gap rule again, as a condition on each slot instead of a scan: follow the
// last slot in the gap that is a begin that expands or an end that does not,
// except any from a begin that expands through its own end.
function expectedAnchor(slots, index, fault) {
  const visible = scalarsOf(slots), from = index ? slots.indexOf(visible[index - 1]) + 1 : 0
  const to = index < visible.length ? slots.indexOf(visible[index]) : slots.length
  const between = slots.slice(from, to).filter(op => op.action !== "insert")
  const closed = between.flatMap((op, i) => {
    const end = between.findIndex(other => other.begin === op.id)
    return op.action === "markBegin" && op.expand && end > i ? [[i, end]] : []
  })
  const stops = between.filter((op, i) => op.expand === (op.action === "markBegin") && (fault === "inside" || !closed.some(([a, b]) => a <= i && i <= b)))
  if (fault === "nearest") stops.length = 0
  return (fault === "first" ? stops[0] : stops.at(-1))?.id ?? visible[index - 1]?.id ?? "_head"
}
function expectedOps(history, actor, edit, fault) {
  const slots = tree(history), ops = history.flatMap(tx => tx.ops), object = ops[0].id
  let next = 1 + Math.max(...ops.map(op => split(op.id)[0]))
  const id = () => `${next++}@${actor}`, anchor = i => expectedAnchor(slots, i, fault)
  const [action, , from, to, name, ...rest] = edit
  if (action === "splice") {
    let elem = anchor(from)
    const inserts = [...name].map(scalar => {
      const op = { id: id(), action: "insert", object, elem, value: { str: scalar }, pred: [] }
      elem = op.id
      return op
    })
    return [...inserts, ...scalarsOf(slots).slice(from, from + to).map(t => ({ id: id(), action: "del", object, elem: t.id, pred: [t.id] }))]
  }
  const expand = rest.at(-1), value = action === "mark" ? rest[0] : none
  if (from === to && expand === "none") return []
  const begin = { id: id(), action: "markBegin", object, elem: anchor(from), name, value, expand: expand === "before" || expand === "both", pred: [] }
  const elem = from === to ? begin.id : anchor(to)
  return [begin, { id: id(), action: "markEnd", object, elem, expand: expand === "after" || expand === "both", pred: [] }]
}

// Read the operations back from the bytes, which the model itself never does.
function decode(bytes) {
  const file = Buffer.from(bytes, "hex"), { broken, chunks } = inspectFile(file)
  assert.deepEqual([[...broken], chunks.length, chunks[0].trailing], [[], 1, 0])
  const [{ hash, deps, actor, seq, columns }] = chunks
  const fail = rule => { throw Error(rule) }
  const c = new Cursor(file, fail)
  c.take(9)
  const body = new Cursor(c.sized(), fail)
  body.take(32 * body.uleb())
  body.sized()
  body.uleb()
  const start = body.uleb()
  assert.deepEqual([body.leb(true), body.sized().length], [0n, 0])
  const table = [actor, ...Array.from({ length: body.uleb() }, () => body.sized().toString("hex"))]
  const raw = new Cursor(Buffer.from(columns.get(0x57)), fail), at = (spec, i) => columns.get(spec)[i] ?? null
  const ref = (by, counter) => `${counter}@${table[by]}`
  let p = 0
  const ops = Array.from({ length: columns.rows }, (_, i) => {
    const pred = Array.from({ length: at(0x70, i) }, () => ref(at(0x71, p), at(0x73, p++)))
    const id = `${start + i}@${actor}`, action = at(0x42, i), meta = at(0x56, i), name = at(0xa5, i)
    if (action === 4) return { id, action: "makeText", object: "_root", key: Buffer.from(at(0x15, i), "hex").toString(), pred }
    const elem = at(0x11, i) === null ? at(0x13, i) === 0 && "_head" : ref(at(0x11, i), at(0x13, i))
    const op = { id, object: ref(at(1, i), at(2, i)), elem, pred }, text = raw.take(meta >> 4).toString()
    assert.equal(at(0x34, i), action !== 3)
    if (action === 1) return { ...op, action: "insert", value: { str: text } }
    if (action === 3) return { ...op, action: "del" }
    assert.equal(action, 7)
    const expand = at(0x94, i) ?? false
    if (name === null) {
      assert.equal(meta, 0)
      return { ...op, action: "markEnd", expand }
    }
    assert.ok(meta < 3 || meta % 16 === 6)
    const value = meta % 16 === 6 ? { str: text } : [none, no, yes][meta]
    return { ...op, action: "markBegin", name: Buffer.from(name, "hex").toString(), value, expand }
  })
  assert.ok(raw.done)
  // Columns of nothing but defaults are left out.
  assert.equal(columns.specs.includes(0x94), ops.some(op => op.expand))
  assert.equal(columns.specs.includes(0xa5), ops.some(op => op.name !== undefined))
  return { actor, seq, start, ops, deps, hash, bytes }
}

test("generated edits choose the expected gaps, and their bytes read back", () => {
  let seed = 7
  const random = n => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ seed >>> 15, 1 | seed)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return ((x ^ x >>> 14) >>> 0) % n
  }
  const pick = list => list[random(list.length)]
  const seen = { noop: 0, empty: 0, joined: 0, nearest: 0, first: 0, inside: 0 }
  for (let round = 0; round < 60; round++) {
    const base = start(pick(["", "a", "a\u{1f4a1}b", "abcd"])), replicas = { bb: base, bb00: base, "0100": base }
    for (let step = 0; step < 16; step++) {
      const actor = pick(Object.keys(replicas)), before = replicas[actor]
      if (random(4) === 0) {
        replicas[actor] = join(before, replicas[pick(Object.keys(replicas))])
        if (observe(replicas[actor]).heads.length > 1) seen.joined++
      } else {
        const size = [...observe(before).state.t.text].length, i = random(size + 1), j = i + random(Math.min(3, size - i) + 1)
        const edit = pick([splice(i, j - i, pick(["", "x", "\u{1f4a1}y"])), mark(i, j, pick(["b", "i"]), pick([yes, none, str(""), str("\u{1f4a1}")]), pick(expands)), unmark(i, j, "b", pick(expands))])
        const after = replicas[actor] = author(before, actor, edit), ops = expectedOps(before, actor, edit)
        if (!ops.length) {
          assert.equal(after, before)
          seen.noop++
          continue
        }
        const tx = after.at(-1)
        assert.deepEqual(tx.ops, ops)
        assert.deepEqual(decode(tx.bytes), tx)
        if (i === j && edit[0] !== "splice") seen.empty++
        for (const fault of ["nearest", "first", "inside"]) if (JSON.stringify(expectedOps(before, actor, edit, fault)) !== JSON.stringify(ops)) seen[fault]++
      }
      assert.deepEqual(report(observe(replicas[actor])), read(replicas[actor]))
    }
  }
  assert.ok(Object.values(seen).every(n => n > 5), JSON.stringify(seen))
})

test("gaps by hand: after deletion, pairs that expand are passed over", () => {
  // Delete the only marked scalar, then type at its place.
  for (const [expand, line] of [["none", "axc"], ["before", "axc"], ["after", "axc"], ["both", "axc"]]) {
    const history = start("abc", mark(1, 2, "b", yes, expand), splice(1, 1, ""), splice(1, 0, "x"))
    assert.equal(show(history), line)
    assert.equal(history.at(-1).ops[0].elem, expand === "none" ? "6@aa" : "2@aa")
  }
  // The end of the link lies inside the bold: automerge#1650.
  const linked = start("q", mark(0, 1, "b", yes, "after"), mark(0, 1, "link", str("u")), splice(0, 1, ""), splice(0, 0, "i"))
  assert.equal(show(linked), "[i|b]")
})

// The bytes and hashes pinned here were synthetic edits also authored by the
// public API of Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and
// JavaScript 3.6.0 (bc2d09ef52672fc7b1453d249c2995e9345ea381), which share a core.
test("exact change bytes: marks, unmarks and empty ranges", () => {
  const base = start("ab"), tails = [
    [mark(0, 1, "b", yes, "none"), "01aa02040000000901020202110413033402420256037002a501050200020100017f007e0002000202077e020002007f01620001"],
    [mark(0, 2, "b", no, "before"), "01aa02040000000a01020202110413033402420256037002940103a501050200020100017f007e0003000202077e010002000001017f01620001"],
    [mark(1, 2, "é", str("💡"), "after"), "01aa02040000000b010202021102130334024202560357047002940102a501060200020102007e0201000202077e4600f09f92a1020001017f02c3a90001"],
    [mark(0, 1, "b", str(""), "both"), "01aa02040000000a01020202110413033402420256037002940102a501050200020100017f007e0002000202077e0600020000027f01620001"],
    [unmark(0, 1, "b", "none"), "01aa02040000000901020202110413033402420256027002a501050200020100017f007e000200020207020002007f01620001"],
    [mark(1, 1, "b", yes, "before"), "01aa02040000000a01020202110213023402420256037002940103a501050200020102000202000202077e020002000001017f01620001"],
    [mark(1, 1, "b", yes, "after"), "01aa02040000000a01020202110213023402420256037002940102a501050200020102000202000202077e0200020001017f01620001"],
    [unmark(0, 0, "b", "both"), "01aa02040000000a01020202110413033402420256027002940102a501050200020100017f007e0004000202070200020000027f01620001"],
  ]
  for (const [edit, bytes] of tails) {
    const tx = author(base, "aa", edit).at(-1)
    assert.equal(tx.bytes.slice(tx.bytes.indexOf(base[0].hash) + 64), bytes, JSON.stringify(edit))
    assert.deepEqual(decode(tx.bytes), tx)
  }
  // An unmark is a mark whose value is null.
  assert.deepEqual(author(base, "aa", mark(0, 1, "b", none)), author(base, "aa", unmark(0, 1)))
  assert.deepEqual(observe(find("names")).heads, [
    "2a0bf9acff28f561eb02d5ba67549c21a33c2fb0cc62aea653c695a01475a2bb",
    "39a866d5062e675548bdc494c417aa9f3b40be168493d288ddc6507dee7609f0",
  ])
})

test("without marks, a history is exactly that of the text model", () => {
  for (const v of textVectors(42)) {
    let text = [], marked = []
    for (const [actor, edit] of [["aa", ["put", [v.key], { text: v.initial }]], ...v.prefix.map(e => ["aa", e]), ...v.left.map(e => ["bb", e])]) {
      text = textEdit(text, actor, edit)
      marked = markEdit(marked, actor, edit)
    }
    assert.deepEqual(marked, text, v.id)
    const { batch, observation } = textCut(text), path = Object.keys(observation.objects)[0], all = observation.state[v.key].text
    assert.deepEqual(markCut(text), { batch, observation: { ...observation, marks: {}, spans: all ? { [path]: [{ text: all }] } : {} } }, v.id)
  }
  // The text model refuses what it does not know.
  for (const edit of [mark(0, 1), unmark(0, 1)]) assert.throws(() => textEdit(start("ab"), "aa", edit), /splice of the text/)
})

test("names, values and pointers are exact", () => {
  const key = "\ufeffa/~", history = author([], "aa", put("ab", key), mark(0, 1, "__proto__", str(""), "none", key), mark(0, 1, "e\u0301", no, "none", key))
  const { marks, spans } = observe(history), path = "/\ufeffa~1~0"
  assert.deepEqual(marks, { [path]: [{ name: "__proto__", start: 0, end: 1, value: str("") }, { name: "e\u0301", start: 0, end: 1, value: no }] })
  assert.deepEqual(spans, { [path]: [{ text: "a", marks: JSON.parse('{"__proto__":{"str":""},"e\u0301":{"bool":false}}') }, { text: "b" }] })
  const long = "\u00e9".repeat(128)
  assert.deepEqual(observe(start("a", mark(0, 1, long, str(long)))).marks["/t"], [{ name: long, start: 0, end: 1, value: str(long) }])
})

test("histories are immutable and share nothing with an observation", () => {
  const history = start("ab", mark(0, 2)), copy = structuredClone(history), { marks, spans } = observe(history)
  for (const value of [history, history[1], history[1].ops, history[1].ops[0], history[1].ops[0].value]) assert.ok(Object.isFrozen(value))
  marks["/t"][0].value.bool = spans["/t"][0].marks.b.bool = false
  assert.deepEqual(history, copy)
  assert.equal(show(history), "[ab|b]")
})

test("a report is charged for each scalar, name and string", () => {
  // Two marks at 256 each over 256 scalars: 131072. Accents take two bytes, and
  // the second mark splits its bytes between name and value.
  const [one, two] = [mark(0, 256, "\u00e9".repeat(112)), mark(0, 256, "n".repeat(24), str("\u00e9".repeat(100)), "both")]
  const full = start("x".repeat(256), one, two)
  assert.equal(observe(full).spans["/t"].length, 1)
  assert.throws(() => author(start("x".repeat(256), one), "aa", mark(0, 256, "n".repeat(25), str("\u00e9".repeat(100)))), /charged at most 131072/)
  assert.throws(() => author(full, "aa", mark(0, 1, "i")), /charged at most 131072/)
  assert.throws(() => author(full, "aa", splice(255, 0, "y")), /charged at most 131072/)
  // Unmarked text, losing marks, nulls, deleted text and no-ops are free.
  const shorter = mark(0, 256, "n".repeat(24), str("\u00e9".repeat(99) + "z"))
  for (const edit of [unmark(0, 256, "i"), shorter, splice(0, 1, ""), splice(0, 0, ""), splice(128, 1, "y")]) assert.ok(observe(author(full, "aa", edit)))
  // Each branch is at the limit. Together they exceed it.
  const base = start("x".repeat(255), one.with(3, 255), two.with(3, 255))
  const branches = ["bb", "bc"].map(actor => author(base, actor, splice(128, 0, "y")))
  for (const branch of branches) assert.ok(observe(branch))
  assert.throws(() => observe(join(...branches)), /charged at most 131072/)
})

test("refuse edits outside the profile; count both halves of a mark", () => {
  const one = start("a\u{1f4a1}")
  for (const bad of [
    mark(0, 3), mark(1, 0), mark(-1, 1), mark(0.5, 1), mark("0", 1), mark(3, 3), mark(0, 1, ""), mark(0, 1, "n".repeat(257)), mark(0, 1, "\ud83d"), mark(0, 1, 1),
    mark(0, 1).with(5, undefined), mark(0, 1, "b", null), mark(0, 1, "b", true), mark(0, 1, "b", "x"), mark(0, 1, "b", {}), mark(0, 1, "b", { int: "1" }),
    mark(0, 1, "b", { bool: 1 }), mark(0, 1, "b", { null: false }), mark(0, 1, "b", { str: 1 }), mark(0, 1, "b", str("\udca1")), mark(0, 1, "b", str("n".repeat(257))),
    mark(0, 1, "b", { bool: true, null: null }), mark(0, 1, "b", { text: "x" }), mark(0, 1, "b", yes, "start"), mark(0, 1).with(6, undefined), mark(0, 1, "b", yes, "none", "m"),
    [...mark(0, 1), 1], mark(0, 1).slice(0, -1), [...unmark(0, 1), 1], unmark(0, 1).slice(0, -1), unmark(0, 3), unmark(0, 1, ""),
    ["mark", "t", 0, 1, "b", yes, "none"], ["mark", ["t", 0], 0, 1, "b", yes, "none"], ["splitBlock", ["t"], 0, {}], ["insert", ["t", 0], str("x")],
    put(""), splice(3, 0, "x"), splice(0, 0, "\ud83d"), ["updateSpans", ["t"], [], { default: "none" }],
  ]) assert.throws(() => markEdit(one, "aa", bad), /^Error: expected/, JSON.stringify(bad))
  assert.throws(() => markEdit([], "aa", mark(0, 0)), /mark on the text/)
  assert.throws(() => markEdit(one, "A0", mark(0, 1)), /actor hex/)

  const full = start("x".repeat(509), mark(0, 1))
  assert.equal(full.flatMap(tx => tx.ops).length, 512)
  assert.equal(markEdit(full, "aa", mark(1, 1)), full)
  assert.throws(() => start("x".repeat(510), mark(0, 1)), /512 operations/)
  // A mark's slots cannot be deleted like scalars.
  const marked = start("a", mark(0, 1)), [tx] = author(marked, "aa", splice(0, 1, "")).slice(-1)
  assert.throws(() => observe([...marked, { ...tx, ops: [{ ...tx.ops[0], elem: "3@aa", pred: ["3@aa"] }] }]), /element inserted earlier/)
})
