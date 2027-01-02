import assert from "node:assert/strict"
import test from "node:test"
import { markCut, markEdit } from "../runner/mark-model.js"
import { extraMarkSaveVectors } from "../runner/mark-save-vectors.js"
import { frameMarkedInputs } from "../runner/mark-splices.js"
import { markWriteVectors } from "../runner/mark-write-vectors.js"
import { validate } from "../runner/schema.js"

const vectors = extraMarkSaveVectors(42)
const find = id => vectors.find(v => v.id === id)
const textOf = history => Object.values(markCut(history).observation.state)[0].text
const isSlot = op => ["insert", "markBegin", "markEnd"].includes(op.action)
const split = id => [parseInt(id), id.split("@")[1]]
const byActor = (a, b) => a < b ? -1 : a > b ? 1 : 0
const order = (a, b) => split(a.id)[0] - split(b.id)[0] || byActor(split(a.id)[1], split(b.id)[1])

// A reading that shares no code with the model. Every insertion, including both
// ends of each mark, hangs from its anchor. List a node, then its children from
// the greatest operation ID down.
function list(history, sort = order) {
  const ops = history.flatMap(tx => tx.ops), deleted = new Set(ops.flatMap(op => op.pred))
  const children = Map.groupBy(ops.filter(isSlot), op => op.elem), listed = [], stack = [{ id: "_head" }]
  while (stack.length) {
    const node = stack.pop()
    if (node.action) listed.push({ ...node, deleted: deleted.has(node.id) })
    stack.push(...(children.get(node.id) ?? []).toSorted(sort))
  }
  return listed
}
// The mark that an end closes was begun by the operation before it.
const before = id => `${split(id)[0] - 1}@${split(id)[1]}`

// Each visible scalar with the marks open there, and the winner for each name.
function cells(history, { sort = order, nearest = false } = {}) {
  const open = [], cells = []
  for (const op of list(history, sort)) {
    if (op.action === "markBegin") open.push(op)
    else if (op.action === "markEnd") open.splice(nearest ? -1 : open.findIndex(({ id }) => id === before(op.id)), 1)
    else if (!op.deleted) {
      const winners = [...Map.groupBy(open, ({ name }) => name).values()].map(same => same.toSorted(sort).at(-1))
      cells.push({ str: op.value.str, open: [...open], winners })
    }
  }
  return cells
}

// One line: plain text, and [text|name,name=value] for what is marked. True is
// left out.
function show(history, reading) {
  const runs = []
  for (const { str, winners } of cells(history, reading)) {
    const marks = winners.map(({ name, value: { str, bool } }) => [name, str ?? bool]).filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a < b ? -1 : 1).map(([name, value]) => value === true ? name : `${name}=${value}`).join()
    if (runs.at(-1)?.[1] === marks) runs.at(-1)[0] += str
    else runs.push([str, marks])
  }
  return runs.map(([text, marks]) => marks ? `[${text}|${marks}]` : text).join("")
}

// The schedule of text-documents.js. Each process knows a file, as reopen gives
// it back, and what is delivered to it later.
const stages = ["base", "right", "joined", "next", "merged", "last", "fresh"]
function play(v, reopen = history => history) {
  const a = v.leftActor ?? "bb", b = v.rightActor ?? "bc", steps = []
  const by = (history, actor, ...edits) => edits.reduce((from, edit) => {
    const to = markEdit(from, actor, edit)
    steps.push({ edit, from, to })
    return to
  }, history)
  const base = reopen(v.base), left = by(base, a, ...v.left), right = by(base, b, ...v.right)
  const joined = [...reopen(right), ...left.slice(base.length)], next = by(reopen(joined), a, v.next)
  const late = by(reopen(right), b, v.late), merged = [...reopen(next), ...late.slice(right.length)]
  const last = by(merged, b, v.last), fresh = by(reopen(last), a, v.fresh)
  return { steps, views: { base, right, joined, next, merged, last, fresh }, returned: reopen(fresh) }
}
const displays = (v, { reopen, ...reading } = {}) => {
  const { views, returned } = play(v, reopen)
  return [...Object.values(views), returned].map(history => show(history, reading))
}

// What each edit follows: a letter, <name for the beginning of a mark or name>
// for its end, with an ordinal in schedule order if there are several. A mark
// gives both its anchors, as in 1:y, and a deletion alone a dash.
function anchors(v) {
  const { steps } = play(v), labels = new Map([["_head", "head"]]), named = new Map()
  const all = [...v.base, ...steps.map(({ to }) => to.at(-1))].flatMap(tx => tx.ops)
  for (const [i, { id, action, name, value }] of all.entries()) {
    const label = { insert: value?.str, markBegin: `<${name}`, markEnd: `${all[i - 1]?.name}>` }[action]
    if (label) named.set(label, [...named.get(label) ?? [], id])
  }
  for (const [label, ids] of named) ids.forEach((id, i) => {
    const n = ids.length === 1 ? "" : i + 1
    labels.set(id, label.length > 1 && label.endsWith(">") ? `${label.slice(0, -1)}${n}>` : label + n)
  })
  return steps.map(({ edit, to }) => {
    const { ops } = to.at(-1)
    if (edit[0] !== "splice") return ops.map(op => labels.get(op.elem)).join(":")
    return edit[4] ? labels.get(ops[0].elem) : "-"
  }).join(" ")
}

const long = "n".repeat(248), bulb = "\u{1f4a1}", bulbs = bulb.repeat(63), exes = n => "x".repeat(n)

// Worked by hand from the edits. First the anchors, in the order left, right,
// next, late, last and fresh. Then the views in the order of stages. All but
// merged are also files.
const exact = "[x|b,b\0=v\0z,\ufeffb=\ufeffv]2"
const expected = {
  "exact-names": ["2 2 A C N Z", ...["", "C", "CA", "CAN", "CLAN", "CLANZ", "CLANZF"].map(s => exact + s)],
  "bare-marks": ["head head:A head:<b2 - head head:b1> b1>", "", "", "[A|b]", "", "L", "[L|b=]", "[LF|b=]"],
  "late-into-erased": ["- b1>:<k a b1> b1>:Z", "[ab|b]", "[ab|b]", "", "", "[R|b]", "[R|b]Z", "[R|b][Z|b=false]"],
  masked: ["- 2 1:<c3 c2> c2>:L c4>", "1xy2", "1xy2.", "12.", "12.", "1[L|c=r]2.", "1L2.", "1L[F|c=r]2."],
  "crossed-erased": [
    "c1> b a - c2> c2>:<c3 A:c1> c4>", "[a|c=r][bcd|c=g]", "", "[A|c=r][BC|c=g]", "[A|c=r][BC|c=g]N", "[A|c=r][BC|c=g]N",
    "[A|c=r]B[C|c=g]N", "[A|c=r]B[FC|c=g]N",
  ],
  "dead-anchors": [
    "d a c - - c:d A a:c N:b b", "abcd", "abc[d|k]", "AbC[d|k]....", "ANbC[d|k]....", "AN[bC|b][d|k]....",
    "ANb[C|b][d|k]....", "ANbF[C|b][d|k]....",
  ],
  "early-actors": [
    "1:c1> c1> 1:c1> c3> c1>:c3> c3>:C C <c5:Z", "1[x|c=r]2", "1[x|c=b]C2", "1[xA|c=b][C|c=g]2", "1[x|c=b]A[C|c=g]2",
    "1[x|c=b]A[C|c=w]2", "1[x|c=b]A[CZ|c=w]2", "1[x|c=b]ACZ2",
  ],
  "name-edge": [
    `${long}> x1 - head:x1 head head:x2`, `[${exes(126)}|${long}]`, `[xC${exes(125)}|${long}]`, `[xC${exes(125)}|${long}]A`,
    `[C${exes(125)}|${long}]A`, `[C${exes(125)}|${long}]A`, `Z[${exes(125)}|${long}]A`, `[Z|n][x|n,${long}][${exes(124)}|${long}]A`,
  ],
  "value-edge": [
    "- v1> b:v1> v1>:C <v3 head:<v2", `[abc|v=${bulbs}]`, `[abc|v=${bulbs}]C`, `[bc|v=${bulbs}]C`, `[b|v=${bulbs}][c|v=]C`,
    `[b|v=${bulbs}][c|v=]C`, `[b|v=${bulbs}][c|v=]${bulb}C`, `b[c|v=]${bulb}C`,
  ],
  // c4> is the end of the removal by 00 and 0c2 the last value under that by 0c.
  "many-pairs": [
    "c4> c4>:A c53> - - c4>:<c54 c4>:<c55 c4>:B c4> - c56>", "ab", "", "A[B|c=0c2]", "[AB|c=n]",
    "[L|c=0c2][AB|c=n]", "[L|c=0c2][B|c=n]", "[L|c=0c2][B|c=n][F|c=0c2]",
  ],
  "full-history": ["- x249:x250 head:<b3 b2> b2>:L L", `[${exes(250)}|b]`, `[${exes(249)}|b]x`, "", "", "[L|b]", "[L|b=]", "[LFG|b=]"],
}

test("hand-worked anchors and the formatting of every file", () => {
  assert.deepEqual(vectors.map(v => v.id), Object.keys(expected))
  for (const [id, [gaps, ...shows]] of Object.entries(expected)) {
    const { views } = play(find(id))
    assert.deepEqual(Object.keys(views), stages)
    assert.equal(anchors(find(id)), gaps, id)
    assert.deepEqual(Object.values(views).map(history => show(history)), shows, id)
  }
})

test("the scoring model shows the same formatting", () => {
  for (const v of vectors) for (const [stage, history] of Object.entries(play(v).views)) {
    const [spans = []] = Object.values(markCut(history).observation.spans)
    const shown = spans.map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks).sort(([a], [b]) => a < b ? -1 : 1)
      .map(([name, value]) => value.bool === true ? name : `${name}=${Object.values(value)[0]}`).join()}]` : text).join("")
    assert.equal(shown, show(history), `${v.id}:${stage}`)
  }
})

test("edits are valid and in bounds, and each writes one change", () => {
  const fields = Object.keys(markWriteVectors(42)[0]), ids = [...markWriteVectors(42), ...vectors].map(v => v.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const v of vectors) {
    assert.deepEqual(Object.keys(v).slice(0, fields.length), fields)
    for (const { edit, from, to } of play(v).steps) {
      const [action, , index, size] = edit, { length } = Array.from(textOf(from))
      validate("request", { op: "edit", doc: "a", do: [edit] })
      assert.ok(action === "splice" ? index + size <= length : index <= size && size <= length, `${v.id}: ${edit}`)
      assert.equal(to.length, from.length + 1, `${v.id}: ${edit}`)
    }
    const names = new Set(play(v).views.fresh.flatMap(tx => tx.ops).map(op => op.name ?? ""))
    assert.equal(new Set([...names].map(name => name.normalize("NFC"))).size, names.size, v.id)
  }
  assert.equal(frameMarkedInputs(vectors).length, vectors.length)
})

test("histories reach but never exceed the limits", () => {
  const sizes = Object.fromEntries(vectors.map(v => {
    const { fresh } = play(v).views
    return [v.id, [fresh.length, new Set(fresh.map(tx => tx.actor)).size, fresh.flatMap(tx => tx.ops).length]]
  }))
  assert.deepEqual(sizes["many-pairs"].slice(0, 2), [64, 16])
  assert.equal(sizes["full-history"][2], 512)
  for (const [changes, actors, ops] of Object.values(sizes)) assert.ok(changes <= 64 && actors <= 16 && ops <= 512)
})

// The size of a nullable string column: runs of nulls, runs of equal names and
// runs of names that differ from their neighbors.
function nameBytes(names) {
  const size = n => n < 128 ? 1 : 2, signed = n => n < 64 ? 1 : 2
  const runs = []
  for (const name of names) runs.at(-1)?.name === name ? runs.at(-1).n++ : runs.push({ name, n: 1 })
  let bytes = 0, literal = false
  for (const { name, n } of runs) {
    if (name === null) bytes += 1 + size(n)
    else bytes += (n > 1 ? signed(n) : literal ? 0 : 1) + size(name.length) + name.length
    literal = name !== null && n === 1
  }
  return bytes
}

test("one typed letter takes the names, or the raw values, from 255 to 256 bytes", () => {
  const columns = history => {
    const rows = list(history)
    return { names: nameBytes([null, ...rows.map(op => op.name ?? null)]), values: rows.reduce((n, op) => n + Buffer.byteLength(op.value?.str ?? ""), 0) }
  }
  const sizes = (id, column) => ["base", "right"].map(stage => columns(play(find(id)).views[stage])[column])
  assert.deepEqual(sizes("name-edge", "names"), [255, 256])
  assert.deepEqual(sizes("value-edge", "values"), [255, 256])
  for (const v of vectors) for (const history of Object.values(play(v).views)) {
    const { names, values } = columns(history)
    assert.ok(names < 256 || v.id === "name-edge", `${v.id} ${names}`)
    assert.ok(values < 256 || v.id === "value-edge", `${v.id} ${values}`)
  }
})

test("vectors are reproducible and none depends on the seed", () => {
  for (const seed of [0, 42, 0x7fffffff]) assert.deepEqual(extraMarkSaveVectors(seed), vectors)
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => extraMarkSaveVectors(seed), RangeError)
})

// Wrong peers, each right until it reopens a file. They forget something that
// the file had to keep, and every later reading and edit follows from that. A
// boundary that is lost stays here under a name that nobody reads, with flags
// that never attract an edit, so what follows it keeps a place.
const rewrite = change => history => {
  const edit = change(history)
  return history.map(tx => ({ ...tx, ops: tx.ops.map(op => isSlot(op) ? { ...op, ...edit(op) } : op) }))
}
const lose = choose => rewrite(history => {
  const begins = history.flatMap(tx => tx.ops).filter(op => op.action === "markBegin")
  const lost = new Set(begins.filter(choose(cells(history))).map(op => op.id))
  return ({ id, action }) => action === "markBegin" && lost.has(id) ? { name: "lost", value: { null: null }, expand: false }
    : action === "markEnd" && lost.has(before(id)) ? { expand: true } : {}
})
const marks = f => rewrite(() => op => op.action === "markBegin" ? f(op) : {})
const has = (marks, { id }) => marks.some(mark => mark.id === id)
// Follow the nearest anchor that is not a deleted letter.
const anchored = rewrite(history => {
  const slots = new Map(list(history).map(op => [op.id, op]))
  return ({ elem }) => {
    while (slots.get(elem)?.deleted) elem = slots.get(elem).elem
    return { elem }
  }
})
const dropEmpty = lose(shown => mark => !shown.some(({ open }) => has(open, mark)))
const faults = [
  ["a leading U+FEFF is stripped", { reopen: marks(({ name }) => ({ name: name.replace(/^\ufeff/, "") })) }, ["exact-names"]],
  ["a zero byte ends a string", { reopen: marks(({ value }) => value.str ? { value: { str: value.str.split("\0")[0] } } : {}) }, ["exact-names"]],
  ["marks over no letters are left out", { reopen: dropEmpty }, ["late-into-erased", "masked", "crossed-erased", "many-pairs", "full-history"]],
  ["marks that others hide are left out", { reopen: lose(shown => mark => !shown.some(({ winners }) => has(winners, mark))) }, ["masked", "many-pairs"]],
  ["removals are left out", { reopen: lose(() => ({ value }) => value.null === null) }, ["masked", "dead-anchors", "early-actors", "many-pairs"]],
  ["empty strings are removals", { reopen: marks(({ value }) => value.str === "" ? { value: { null: null } } : {}) }, ["bare-marks", "value-edge", "full-history"]],
  ["flags are lost", { reopen: rewrite(() => op => op.action === "insert" ? {} : { expand: false }) }, ["dead-anchors", "early-actors", "many-pairs"]],
  ["every edge expands", { reopen: rewrite(() => op => op.action === "insert" ? {} : { expand: true }) }, ["late-into-erased", "masked", "crossed-erased", "value-edge"]],
  ["anchors skip deleted letters", { reopen: anchored }, ["late-into-erased", "crossed-erased", "dead-anchors", "full-history"]],
  ["an end closes the nearest mark", { nearest: true }, ["crossed-erased", "early-actors"]],
  ["equal counters go to the lesser actor", { sort: (a, b) => split(a.id)[0] - split(b.id)[0] || -byActor(split(a.id)[1], split(b.id)[1]) }, ["early-actors", "many-pairs"]],
]
for (const [name, wrong, ids] of faults) test(`formatting exposes: ${name}`, () => {
  for (const id of ids) assert.notDeepEqual(displays(find(id), wrong), displays(find(id)), id)
})

test("marks dropped from a file without letters first show when the late letter arrives", () => {
  for (const id of ["late-into-erased", "masked", "full-history"]) {
    const right = displays(find(id)), wrong = displays(find(id), { reopen: dropEmpty })
    assert.equal(stages[right.findIndex((view, i) => view !== wrong[i])], "merged", id)
  }
})
