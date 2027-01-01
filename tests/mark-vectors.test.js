import assert from "node:assert/strict"
import test from "node:test"
import { markCut } from "../runner/mark-model.js"
import { markVectors } from "../runner/mark-vectors.js"

const vectors = markVectors(42)
const find = id => vectors.find(v => v.id === id)
const seeded = Array.from({ length: 200 }, (_, seed) => markVectors(seed).at(-1))
const flags = ["before", "after", "both", "none"]

// A reading that shares no code with the model. All insertions, including the
// two ends of each mark, form a tree: each hangs from its anchor. List a node,
// then its children from the greatest operation ID down. A mark covers the
// scalars listed between its ends. Per name, the greatest ID counts. Each rule
// can be replaced with a wrong one.
const byActor = (a, b) => a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0
const order = (a, b) => a.counter - b.counter || byActor(a, b)
const rules = {
  order,
  keepOrphans: true,
  name: name => name,
  end: (begin, listed) => listed.findIndex(op => op.action === "markEnd" && op.actor === begin.actor && op.counter === begin.counter + 1),
  covers: ({ from, to }, at) => from < at && at < to,
  winner: marks => marks.toSorted((a, b) => order(b.begin, a.begin))[0],
  counts: () => true,
  shows: value => value !== null,
}

function list(history, rule) {
  const children = new Map(), deleted = new Set(), listed = []
  for (const op of history.flatMap(tx => tx.ops)) {
    if (op.action === "del") deleted.add(op.elem)
    if (!["insert", "markBegin", "markEnd"].includes(op.action)) continue
    const [counter, actor] = op.id.split("@"), [value] = Object.values(op.value ?? { null: null })
    children.set(op.elem, [...children.get(op.elem) ?? [], { ...op, counter: Number(counter), actor, value }])
  }
  const visit = id => {
    for (const op of (children.get(id) ?? []).toSorted((a, b) => rule.order(b, a))) {
      op.deleted = deleted.has(op.id)
      listed.push(op)
      if (rule.keepOrphans || !op.deleted) visit(op.id)
    }
  }
  visit("_head")
  return listed
}

// Each visible scalar with an object from mark name to plain value.
function read(history, rule = rules) {
  const listed = list(history, rule)
  const marks = listed.flatMap((begin, from) =>
    begin.action === "markBegin" && rule.counts(begin) ? [{ begin, from, to: rule.end(begin, listed), listed }] : [])
  return listed.flatMap((op, at) => {
    if (op.action !== "insert" || op.deleted) return []
    const over = Map.groupBy(marks.filter(mark => rule.covers(mark, at)), ({ begin }) => rule.name(begin.name))
    const shown = [...over].map(([name, same]) => [name, rule.winner(same).begin.value])
    return [[op.value, Object.fromEntries(shown.filter(([, value]) => rule.shows(value)).sort(([a], [b]) => a < b ? -1 : 1))]]
  })
}

// Join scalars that show the same marks. A plain string has none.
function runs(cells) {
  const out = []
  for (const [char, marks] of cells) {
    const same = out.at(-1) && JSON.stringify(out.at(-1)[1]) === JSON.stringify(marks)
    if (same) out.at(-1)[0] += char
    else out.push([char, marks])
  }
  return out.map(([text, marks]) => Object.keys(marks).length ? [text, marks] : text)
}
const final = (id, rule) => runs(read(find(id).history, rule))

// Every cut a reader sees: each prefix, forward and then taking the newest
// change whose dependencies have arrived.
function cuts(history) {
  const reverse = [], waiting = history.toReversed()
  while (waiting.length) {
    const at = waiting.findIndex(tx => tx.deps.every(hash => reverse.some(past => past.hash === hash)))
    assert.notEqual(at, -1)
    reverse.push(...waiting.splice(at, 1))
  }
  return [history, reverse].flatMap(all => all.map((_, i) => all.slice(0, i + 1)))
}

const bold = { bold: true }, em = { em: true }, code = { code: true }, link = { link: "u" }
const red = { color: "red" }, blue = { color: "blue" }
const edge = {
  lesser: ["[<", ["xy>", bold], "][", ["<xy", bold], ">]--"],
  greater: ["[", ["<xy", bold], ">][<", ["xy>", bold], "]--"],
}
const wide = "\u{1f4a1}".repeat(64)

// Worked by hand: the text in the end, in runs of equally marked scalars.
const expected = {
  "typed-before": ["[", ["{(<xy", bold], ")}>]"],
  "typed-after": ["[{(<", ["xy)}>", bold], "]"],
  "typed-both": ["[", ["{(<xy)}>", bold], "]"],
  "typed-none": ["[{(<", ["xy", bold], ")}>]"],
  ...Object.fromEntries(flags.flatMap(flag => Object.entries(edge).map(([side, text]) => [`edge-${flag}-${side}`, text]))),
  // Two expanding edges: after the beginning. Two that do not expand: after the end.
  "meet-alike-end-first": ["|", ["a", em], ["-b", code], "|", ["c", em], "+", ["d", code], "|..."],
  "meet-unlike-end-first": ["|", ["a-", em], ["b", code], "|", ["c", em], ["+d", code], "|..."],
  "meet-alike-begin-first": ["|", ["a", em], ["-", { code: true, em: true }], ["b", code], "|", ["c", em], ["+d", code], "|..."],
  "meet-unlike-begin-first": ["|", ["a-", em], ["b", code], "|", ["c", em], ["+d", code], "|..."],
  "stacked-lesser": ["[", ["(x", { code: true, em: true }], [")", em], "][", ["<y", { code: true, em: true }], ">]"],
  "stacked-greater": ["[", ["(", em], ["x", { code: true, em: true }], ")][", ["<", em], ["y", { code: true, em: true }], [">", code], "]"],

  "expired-bold": ["[i", ["?!", bold], "]"],
  "expired-linked": ["[", ["i?!", bold], "]"],
  "expired-flags": ["1-2-3", ["-?-", { both: true }], "45"],
  "hidden-children": ["(", ["xz", bold], ")]"],
  "boundary-children": [["-<(", bold], ">)]"],
  "marks-on-marks": ["[", ["!?+-", { b: true, d: true }], ["y", { b: true, c: true, d: true }], "]"],
  "delayed-run": ["[", ["{helloxyworld", bold], "]"],

  "overlap-lesser": [["ab", red], ["c-ef", blue]],
  "overlap-greater": [["abc-", red], ["ef", blue]],
  "overlap-counter": ["+", ["ab-c", red], ["ef", blue]],
  nested: [["c", blue], "+-e", ["f", blue], ["g", red]],
  "unmark-lesser": [["a", bold], "-b", ["cde+f", bold]],
  "unmark-greater": [["a", bold], "-bcde+", ["f", bold]],
  neighbors: [["abdef", red]],
  "delete-across": [["LD", { bold: true, link: "u" }], ["e", link]],

  values: [["ab", { v: false }], ["cd", { v: "" }], ["e", { v: "null" }], ["f", { v: "0" }], "g"],
  nulls: ["a", ["b", { v: "" }], "c", ["de", { v: false, w: "" }]],
  names: [
    ["ab", bold], ["c", { Bold: true, bold: true, "bold ": true }],
    ["de", { Bold: true, "bold ": true, "\ufeffbold": true }],
    ["f", { Bold: true, bold: true, "bold ": true, "~1/~0": true, "\ufeffbold": true }],
    ["g", { " ": true, Bold: true, bold: true, "bold ": true, constructor: true, "~1/~0": true, "\ufeffbold": true }],
  ],
  "name-bytes": [["a", { "\u{10000}": "\uffff", "\uffff": "\u{1f4a1}" }], ["cd", { [wide]: "\u00e9".repeat(128) }]],
  "equivalent-names": [["a", { "\u00e9": "\u00e9" }], ["b", { "e\u0301": "e\u0301", "\u00e9": "\u00e9" }], ["cd", { "e\u0301": "e\u0301" }]],

  graphemes: [["\u{1f469}", { color: "\u{1f469}" }], "\u200d\u{1f4bb}e\u0300\u0301", ["\u{1f1ec}", link], "\u{1f1eb}\u{1f1e7}"],
  "accent-at-end": [
    "\u0301", ["\u00e9", link], ["\u0301", { color: "\u0301", link: "u" }], ["\ufffc\u{1f4a1}\ufe0f", { color: "\u0301" }],
  ],
  "replaced-0": ["x-x"],
  "replaced-1": [["x", bold], "-x"],

  repeated: ["[(x", [")>", bold], "]"],
  "empty-ranges": ["[ayxz]"],
  "empty-text": [["a", bold], "c"],
  "counter-9-10": ["[", ["<bc", bold], ">def]."],
  "counter-10-9": ["[<", ["bc>", bold], "def]."],
  "actor-prefix": ["[", ["<x", red], ["y>]", blue]],
}

test("hand-worked readings of every fixed history", () => {
  assert.deepEqual(vectors.map(v => v.id), [...Object.keys(expected), "seeded-42"])
  for (const [id, text] of Object.entries(expected)) assert.deepEqual(final(id), text, id)
})

// The same reading as tagged ranges by name and as spans.
function report(cells) {
  const tag = value => ({ [typeof value === "string" ? "str" : "bool"]: value })
  const marks = [...new Set(cells.flatMap(([, marks]) => Object.keys(marks)))].flatMap(name => {
    const ranges = []
    for (const [at, [, marks]] of cells.entries()) {
      if (!Object.hasOwn(marks, name)) continue
      const last = ranges.at(-1)
      if (last?.end === at && last.value === marks[name]) last.end++
      else ranges.push({ name, start: at, end: at + 1, value: marks[name] })
    }
    return ranges.map(range => ({ ...range, value: tag(range.value) }))
  })
  const spans = runs(cells).map(run => typeof run === "string" ? { text: run }
    : { text: run[0], marks: Object.fromEntries(Object.entries(run[1]).map(([name, value]) => [name, tag(value)])) })
  return { marks, spans }
}
const sorted = marks => marks.toSorted((a, b) => a.start - b.start || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

test("the scoring model agrees with the tree at every prefix in both orders", () => {
  for (const v of [...vectors, ...seeded]) {
    for (const [i, history] of cuts(v.history).entries()) {
      const { observation } = markCut(history), cells = read(history), { marks, spans } = report(cells)
      const at = `${v.id} ${i}`, only = object => Object.values(object)[0] ?? []
      assert.equal(only(observation.state).text, cells.map(([char]) => char).join(""), at)
      assert.deepEqual(sorted(only(observation.marks)), sorted(marks), at)
      assert.deepEqual(only(observation.spans), spans, at)
    }
  }
})

test("histories are short, complete, dependency-first and have branches", () => {
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const { id, history } of vectors) {
    const ops = history.flatMap(tx => tx.ops), seen = new Set(), sequences = new Map()
    assert.ok(history.length <= 16 && ops.length <= 32, id)
    for (const { hash, deps, actor, seq } of history) {
      assert.ok(!seen.has(hash) && deps.every(dep => seen.has(dep)), id)
      assert.equal(seq, (sequences.get(actor) ?? 0) + 1, id)
      sequences.set(actor, seq)
      seen.add(hash)
    }
    assert.ok(new Set(history.flatMap(tx => tx.deps)).size < history.reduce((n, tx) => n + tx.deps.length, 0), `${id} never forks`)
    assert.equal(ops.filter(op => op.action === "makeText").length, 1, id)
  }
})

test("mark names and values are exact, bounded and hard to collide", () => {
  const sizes = new Set()
  for (const v of [...vectors, ...seeded]) {
    const begins = v.history.flatMap(tx => tx.ops).filter(op => op.action === "markBegin")
    for (const { name, value } of begins) {
      const bytes = [name, value.str ?? ""].map(s => Buffer.byteLength(s))
      assert.ok(name.isWellFormed() && bytes[0] >= 1 && bytes[0] <= 256 && bytes[1] <= 256, v.id)
      assert.ok(["null", "bool", "str"].includes(Object.keys(value).join()), v.id)
      bytes.forEach((n, i) => sizes.add(`${i}:${n}`))
    }
    const names = new Set(begins.map(op => op.name)), equal = new Set([...names].map(name => name.normalize("NFC")))
    assert.equal(names.size - equal.size, v.id === "equivalent-names" ? 1 : 0, v.id)
  }
  for (const size of ["0:1", "0:256", "1:0", "1:256"]) assert.ok(sizes.has(size), size)
})

test("text hangs from both kinds of boundary, and only some marks expand there", () => {
  for (const [id, kinds] of [
    ["typed-before", ["markBegin", "markEnd"]], ["typed-none", ["markEnd"]], ["typed-both", ["markBegin"]], ["typed-after", []],
    ["boundary-children", ["markBegin", "markEnd"]],
  ]) {
    const ops = new Map(find(id).history.flatMap(tx => tx.ops).map(op => [op.id, op]))
    const anchors = [...ops.values()].filter(op => op.action === "insert").map(op => ops.get(op.elem)?.action)
    assert.deepEqual([...new Set(anchors.filter(kind => kind?.startsWith("mark")))].sort(), kinds, id)
  }
})

test("pairs look alike until the branches join", () => {
  // What each author reads alone, then what they read together.
  const views = (id, size = 1) => {
    const { history } = find(id), actors = [...new Set(history.slice(size).map(tx => tx.actor))]
    const alone = actors.map(actor => {
      const own = [...history.slice(0, size), ...history.slice(size).filter(tx => tx.actor === actor)]
      return runs(read(own.filter((tx, i) => i < size || tx.deps.every(dep => own.some(past => past.hash === dep)))))
    })
    return { alone, together: final(id) }
  }
  for (const [a, b] of [
    ["meet-alike-end-first", "meet-alike-begin-first"], ["overlap-lesser", "overlap-greater"],
    ["unmark-lesser", "unmark-greater"], ["replaced-0", "replaced-1"],
  ]) {
    const [x, y] = [a, b].map(id => views(id, id.startsWith("unmark") ? 2 : 1))
    assert.deepEqual(x.alone, y.alone, a)
    assert.notDeepEqual(x.together, y.together, a)
  }
})

test("only the stored setting differs between marks with concurrent text at both edges", () => {
  // It tells later authors where to type. It does not move text already there.
  for (const side of ["lesser", "greater"]) {
    const [all, settings] = [op => ({ ...op, expand: undefined }), op => op.expand].map(part =>
      new Set(flags.map(flag => JSON.stringify(find(`edge-${flag}-${side}`).history.map(tx => tx.ops.map(part))))))
    assert.deepEqual([all.size, settings.size], [1, 4])
  }
})

test("edits without effect and empty ranges", () => {
  const ops = find("empty-ranges").history.flatMap(tx => tx.ops)
  assert.ok(!ops.some(op => op.name === "none"))
  for (const begin of ops.filter(op => op.action === "markBegin")) {
    const [counter, actor] = begin.id.split("@")
    assert.equal(ops.find(op => op.id === `${Number(counter) + 1}@${actor}`).elem, begin.id)
  }
  assert.ok(find("nulls").history.flatMap(tx => tx.ops).filter(op => op.value && Object.hasOwn(op.value, "null")).length >= 4)
})

test("vectors are reproducible over the 31-bit domain and only one depends on the seed", () => {
  assert.deepEqual(markVectors(42), vectors)
  assert.deepEqual(markVectors(0).slice(0, -1), vectors.slice(0, -1))
  assert.equal(markVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  assert.equal(new Set(seeded.map(v => v.history.at(-1).hash)).size, seeded.length)
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => markVectors(seed), RangeError)
})

// Each wrong rule, with histories whose final reading alone must expose it.
const between = (listed, from, at) => listed.slice(Math.min(from, at) + 1, Math.max(from, at)).every(op => op.action !== "insert" || op.deleted)
// Move text at an edge in or out to suit the setting instead of its place.
const byFlag = ({ begin, from, to, listed }, at) => {
  const first = listed.findIndex((op, i) => i > from && op.action === "insert" && op.elem === begin.elem)
  if (first === at) return begin.expand
  if (to > from && between(listed, to, at) && listed[at].elem === listed[to].elem) return listed[to].expand
  return rules.covers({ from, to }, at)
}
for (const [name, rule, ids] of [
  ["ascending siblings", { order: (a, b) => -order(a, b) }, ["edge-none-lesser", "typed-after", "delayed-run"]],
  ["actor before counter", { order: (a, b) => byActor(a, b) || order(a, b) }, ["edge-none-lesser", "edge-none-greater", "counter-10-9"]],
  ["counters compared as text", { order: (a, b) => byActor({ actor: `${a.counter}` }, { actor: `${b.counter}` }) || byActor(a, b) }, ["counter-9-10", "counter-10-9"]],
  ["an actor below its own prefix", { order: (a, b) => a.counter - b.counter || byActor({ actor: a.actor + "~" }, { actor: b.actor + "~" }) }, ["actor-prefix"]],
  ["marks placed before all text", { order: (a, b) => (a.action !== "insert") - (b.action !== "insert") || order(a, b) }, ["edge-none-lesser", "edge-both-greater", "replaced-0"]],
  ["descendants of deleted text dropped", { keepOrphans: false }, ["expired-bold", "hidden-children", "boundary-children"]],
  ["edges moved to suit the setting", { covers: byFlag }, ["edge-none-lesser", "edge-none-greater", "edge-both-lesser", "edge-both-greater", "edge-before-lesser", "edge-after-greater"]],
  ["last mark listed wins", { winner: marks => marks.at(-1) }, ["overlap-greater", "overlap-counter", "unmark-greater"]],
  ["greatest actor wins", { winner: marks => marks.toSorted((a, b) => byActor(b.begin, a.begin) || order(b.begin, a.begin))[0] }, ["overlap-counter"]],
  ["lowest ID wins", { winner: marks => marks.toSorted((a, b) => order(a.begin, b.begin))[0] }, ["nested", "overlap-lesser", "values"]],
  ["next end closes a mark", { end: ({ id }, listed) => {
    const from = listed.findIndex(op => op.id === id)
    return listed.findIndex((op, i) => i > from && op.action === "markEnd")
  } }, ["nested", "overlap-lesser"]],
  ["a null reveals the mark beneath", { counts: ({ value }) => value !== null }, ["nulls", "unmark-greater", "nested"]],
  ["a null reported as a mark", { shows: () => true }, ["nulls", "values", "repeated"]],
  ["false is no mark", { shows: value => value !== null && value !== false }, ["values", "nulls"]],
  ["an empty string is no mark", { shows: value => value !== null && value !== "" }, ["values", "nulls"]],
  ["names compared by canonical equivalence", { name: name => name.normalize("NFC") }, ["equivalent-names"]],
  ["names without case", { name: name => name.toLowerCase() }, ["names"]],
  ["names trimmed", { name: name => name.trim() }, ["names"]],
  ["a deleted mark forgets its late text", { end: (begin, listed) => {
    const from = listed.indexOf(begin), to = rules.end(begin, listed)
    const original = listed.slice(from, to).some(op => op.action === "insert" && !op.deleted && order(op, begin) < 0)
    return original ? to : -1
  } }, ["expired-bold", "hidden-children", "boundary-children"]],
]) test(`marks expose: ${name}`, () => {
  for (const id of ids) assert.notDeepEqual(final(id, { ...rules, ...rule }), final(id), id)
})
