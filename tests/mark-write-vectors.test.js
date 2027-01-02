import assert from "node:assert/strict"
import test from "node:test"
import { markCut, markEdit } from "../runner/mark-model.js"
import { markWriteVectors } from "../runner/mark-write-vectors.js"
import { validate } from "../runner/schema.js"

const vectors = markWriteVectors(42)
const find = id => vectors.find(v => v.id === id)
const seeded = Array.from({ length: 200 }, (_, seed) => markWriteVectors(seed).at(-1))
const flags = ["before", "after", "both", "none"]
const scalars = text => Array.from(text)
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]

// A reading and an author that share no code with the model. All insertions,
// including both ends of each mark, form a tree: each hangs from its anchor.
// List a node, then its children from the greatest operation ID down.
//
// New text and both ends of a new mark follow the last stop in their gap: a
// beginning that expands or an end that does not. A mark that expands at the
// beginning and lies in the gap with both its ends is passed over, along with
// everything inside it. But if it began inside another mark passed over earlier,
// its own end is an end like any other. Without a stop, they follow the visible
// scalar before the gap. Only the end of a mark on no text follows its own
// beginning instead. Each rule can be replaced with a wrong one.
const byActor = (a, b) => a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0
const order = (a, b) => a.counter - b.counter || byActor(a, b)
const rules = {
  order,
  name: name => name,
  offset: (shown, index) => index,
  boundaries: gap => gap.filter(op => op.action !== "insert"),
  stops: op => op.expand === (op.action === "markBegin"),
  crossed: (begin, passed, at) => passed.some(pair => at(pair[0]) < at(begin) && at(begin) < at(pair[1])),
  // What a mark or unmark of a range asks for, and where its ends go.
  expands: flag => [["before", "both"].includes(flag), ["after", "both"].includes(flag)],
  value: (value, action) => action === "unmark" ? null : value,
  writes: ({ from, to, expand }) => from < to || expand.includes(true),
  begin: (at, { from }) => at(from),
  end: (at, { from, to }, begin) => from === to ? begin : at(to),
}

function list(history, rule) {
  const children = new Map(), deleted = new Set(), listed = [], ends = new Map()
  for (const op of history.flatMap(tx => tx.ops)) {
    if (op.action === "del") deleted.add(op.elem)
    if (!["insert", "markBegin", "markEnd"].includes(op.action)) continue
    const [counter, actor] = op.id.split("@"), [value] = Object.values(op.value ?? { null: null })
    const node = { ...op, counter: Number(counter), actor, value }
    if (op.action === "markEnd") ends.set(`${node.counter - 1}@${actor}`, node)
    children.set(op.elem, [...children.get(op.elem) ?? [], node])
  }
  const stack = [{ id: "_head" }]
  while (stack.length) {
    const node = stack.pop()
    if (node.action) listed.push(Object.assign(node, { deleted: deleted.has(node.id) }))
    stack.push(...(children.get(node.id) ?? []).sort(rule.order))
  }
  for (const begin of listed) if (begin.action === "markBegin") ends.get(begin.id).begin = begin
  return listed
}
const shownOf = listed => listed.filter(op => op.action === "insert" && !op.deleted)

// Each visible scalar with its marks by name, in one line: plain text, and
// [text|name,name=value] for what is marked. True values are left out.
function show(history, rule = rules) {
  const open = new Set(), runs = []
  for (const op of list(history, rule)) {
    if (op.action === "markBegin") open.add(op)
    else if (op.action === "markEnd") open.delete(op.begin)
    else if (!op.deleted) {
      const over = Map.groupBy(open, ({ name }) => rule.name(name))
      const marks = [...over].map(([name, same]) => [name, same.toSorted(rule.order).at(-1).value]).filter(([, value]) => value !== null)
        .sort(([a], [b]) => a < b ? -1 : 1).map(([name, value]) => value === true ? name : `${name}=${value}`).join()
      if (runs.at(-1)?.[1] === marks) runs.at(-1)[0] += op.value
      else runs.push([op.value, marks])
    }
  }
  return runs.map(([text, marks]) => marks ? `[${text}|${marks}]` : text).join("")
}

function anchorOf(listed, index, rule) {
  const shown = shownOf(listed), at = op => listed.indexOf(op)
  const gap = listed.slice(index ? at(shown[index - 1]) + 1 : 0, index < shown.length ? at(shown[index]) : listed.length)
  const slots = rule.boundaries(gap, listed), pairs = []
  for (const end of slots) if (slots.includes(end.begin) && end.begin.expand && !rule.crossed(end.begin, pairs, at)) pairs.push([end.begin, end])
  const stops = slots.filter(op => rule.stops(op) && !pairs.some(pair => at(pair[0]) <= at(op) && at(op) <= at(pair[1])))
  return (stops.at(-1) ?? shown[index - 1])?.id ?? "_head"
}

function author(history, actor, [action, , index, size, ...rest], rule) {
  const listed = list(history, rule), shown = shownOf(listed), ops = []
  const from = rule.offset(shown, index)
  let counter = history.reduce((n, tx) => tx.ops.reduce((m, op) => Math.max(m, parseInt(op.id)), n), 0)
  const add = op => ops.push({ id: `${++counter}@${actor}`, ...op }) && `${counter}@${actor}`
  const at = position => anchorOf(listed, position, rule)
  if (action === "splice") {
    const targets = shown.slice(from, rule.offset(shown, index + size))
    let elem = at(from)
    for (const str of scalars(rest[0])) elem = add({ action: "insert", elem, value: { str } })
    for (const { id } of targets) add({ action: "del", elem: id })
  } else {
    const name = rest[0], expand = rule.expands(rest.at(-1), action)
    const value = rule.value(action === "mark" ? Object.values(rest[1])[0] : null, action)
    const range = { from, to: rule.offset(shown, size), expand, action, name, value, listed, shown }
    if (rule.writes(range)) {
      const begin = add({ action: "markBegin", elem: rule.begin(at, range), name, value: { any: value }, expand: expand[0] })
      add({ action: "markEnd", elem: rule.end(at, range, begin), expand: expand[1] })
    }
  }
  return ops.length ? [...history, { actor, ops }] : history
}

// Every history in which someone authors or joins, and each edit with the
// histories before and after it, in the order of the fields of the vector.
function play(v, edit) {
  const steps = [], [bb, bc] = actorsOf(v)
  const by = (history, actor, ...edits) => edits.reduce((before, e) => {
    const after = edit(before, actor, e)
    steps.push({ edit: e, before, after })
    return after
  }, history)
  const meet = (a, b) => [...a, ...b.filter(tx => !a.includes(tx))]
  const left = by(v.base, bb, ...v.left), right = by(v.base, bc, ...v.right)
  const joined = meet(left, right), next = by(joined, bb, v.next), late = by(right, bc, v.late)
  const met = meet(late, next), last = by(met, bc, v.last), fresh = by(last, bb, v.fresh)
  return { steps, views: { base: v.base, left, right, joined, next, late, met, last, fresh } }
}
const byTree = (v, rule = rules) => play(v, (history, actor, edit) => author(history, actor, edit, rule))
const displays = (v, rule = rules) => Object.values(byTree(v, rule).views).map(history => show(history, rule))

// What decides the bytes of a change, whoever wrote the record.
const records = history => history.map(tx => [tx.actor, tx.ops.map(({ id, action, elem, name, value, expand }) =>
  [id, action, elem, name, value && Object.values(value)[0], expand])])

// What each edit follows: a letter, <name for the beginning of a mark or name>
// for its end, with an ordinal in schedule order if there are several. A mark
// gives the anchors of its beginning and its end, as in 1:y.
function anchors(v, rule = rules) {
  const { steps } = byTree(v, rule), labels = new Map([["_head", "head"]])
  const added = steps.flatMap(({ before, after }) => after.slice(before.length))
  const named = new Map(), all = [...v.base, ...added].flatMap(tx => tx.ops)
  for (const [i, { id, action, name, value }] of all.entries()) {
    const label = action === "insert" ? value.str : action === "markBegin" ? `<${name}` : action === "markEnd" ? `${all[i - 1].name}>` : undefined
    if (label) named.set(label, [...named.get(label) ?? [], id])
  }
  for (const [label, ids] of named) ids.forEach((id, i) => {
    labels.set(id, ids.length === 1 ? label : label.endsWith(">") ? `${label.slice(0, -1)}${i + 1}>` : label + (i + 1))
  })
  return steps.map(({ edit, before, after }) => {
    if (before === after || edit[0] === "splice" && !edit[4]) return "-"
    const { ops } = after.at(-1)
    return (edit[0] === "splice" ? ops.slice(0, 1) : ops).map(op => labels.get(op.elem)).join(":")
  }).join(" ")
}

const bulb = "\u{1f4a1}", balloon = "\u{1f388}", bass = "\u{1d122}", rocket = "\u{1f680}"
const woman = "\u{1f469}", laptop = "\u{1f4bb}", tone = "\u{1f3fd}", grave = "\u0300", acute = "\u0301", zwj = "\u200d", e = "\u00e9"
const all = "after,before,both,none"
const wide = `|${e.repeat(128)}=${bulb.repeat(64)}]`, exes = n => "x".repeat(n)
const sized = length => [
  `1:x x 1:C x:C 1:x <${"n".repeat(length)}4:${"n".repeat(length)}3>`, `1[x|${"n".repeat(length)}=${"v".repeat(80)}]C2`, "1xC2",
  `1[xC|${"n".repeat(length)}=${"v".repeat(80)}]2`,
]

// Worked by hand from the edits. First the anchors, in the order left, right,
// next, late, last and fresh, with - for an edit that
// inserts nothing. Then what bb sees after
// receiving right, what bc sees before last, and the end.
const expected = {
  "marked-before": ["1:y b1> <b1 y 1 x:A y:C b2> <b2", "1D[Bxy|b]AC2", "1D[Bx|b]yA[C|b]2", "1D[Bx|b]FyA[ZC|b]2"],
  "marked-after": ["1:y y 1 y 1 x:A y:C A x", "1BD[xyA|b]C2", "1BD[x|b]yA[C|b]2", "1BD[xF|b]yAZ[C|b]2"],
  "marked-both": ["1:y y <b1 y 1 x:A y:C A <b2", "1D[BxyA|b]C2", "1D[Bx|b]yA[C|b]2", "1D[Bx|b]FyAZ[C|b]2"],
  "marked-none": ["1:y b1> 1 y 1 x:A y:C b2> x", "1BD[xy|b]AC2", "1BD[x|b]yA[C|b]2", "1BD[xF|b]yA[ZC|b]2"],
  "unmarked-flags": [
    "1:a 2:b 3:c 4:d d c b a 2:B c:D b5> a:2", "[1|b]aA[2|b]b[B3|b]c[C4|b]d[D5|b]",
    "[1|b]aA[2bB3|b]cC4dD[5|b]", "[1|b]a[A2bB3|b]cC4dZ[5|b]",
  ],
  "whole-text": [
    "head:y <before:before> <before:before> <both:before> head y none> head:D <r1 <r1:N", `C[xyD|${all}]`,
    `[C|r][xyD|${all},r][N|after,both]`, `Z[xyD|${all}][N|after,both]`,
  ],

  // The link's end comes last, outside the bold, or first and inside it.
  "ends-after-first": ["head:a head:a l> head:a l>:N <k1:k2>", "[a|b,l=u]x", "[a|b,k,l=u]Nx", "[a|k,l=u][N|k]x"],
  "ends-none-first": ["head:a head:a l> head:l> l>:N <k1:k2>", "[a|b,l=u]x", "[a|b,k,l=u][N|b]x", "[a|k,l=u][N|k]x"],
  "meet-end-first": ["1:a a:b <k1 1:<k1 k2>:N k3>", "1[a|e][b|k]2", "1[a|e,k][Nb|k]2", "1[a|e,k]N[Fb|k]2"],
  "meet-begin-first": ["2 a:b 1:a <k1 1:b 1:<k1 <k1:k1>", "1[a|e][b|k]2..", "1[a|e=false][Nb|e=false,k]2..", "1a[Nb|e=false,k=false]2.."],

  "empty-flags": ["1:<before 1:<after 1:<both - 1:<r1 1 1:C C:<r2 <b:<e C", "1C2", "1[C|b]2", "1[CF|b]2"],
  "empty-text": ["head:<b1 head head:<c head head:C - b2>:<b3 b2>:A", "CA", "A", "A"],
  "no-ops": ["- - 1:l> - - - 1:m>", "1[x|b,l=u,m]2", "1[x|b,l=u,m]2", "1[x|l=u,m]2"],
  unseen: ["head:2 head:2 1:<b3 head:1 1:2 b2>:<b6 <b4:b2>", "12", "12", "12"],

  repeated: ["1:x 1:x 1:x 1:x b4> <b4:C <b4:b4> <b6:b6> <b6:b7>", "1[xC|b]2", "1xC2", "1[x|b]C2"],
  toggled: ["x:y x:b2> 1:z z b2> x:C b2>:z head:2", "1x[y|b]zC2", "1x[yNzC|b]2", "[1xyNzC2|b]"],
  values: [
    "head:a v1>:b v2>:c c:d b:e head:b d:f c:g v2>:d head:<v8", "ab[c|v=][d|v=null][e|v=false]fg",
    "ab[c|v=][d|v=null][ef|v=][g|v]", "[abc|v=false]d[ef|v=][g|v]",
  ],
  "overlap-actor": ["head:d b:f a:c head:c head:c2> b:e", "[ab|c=r][cdef|c=b]", "[abc|c=g][def|c=b]", "ab[cde|c=r]f"],
  "overlap-counter": ["f a:e b:f c:. head:c2> b:c1> <c5:c5>", "a[bcde|c=r][f|c=b].", "[abc|c=r]def.", "[ab|c=r]cdef."],
  nested: ["head:e a:c b:d c <c3 a:N N:c3>", "[a|c=r][bc|c=b][d|c=][e|c=r]", "[a|c=r][bLN|c=b][d|c=][e|c=r]", "[a|c=r]bLN[de|c=r]"],
  hidden: ["head:2 1:b1> 1:b1> b1> <b4:C <b4 <b4:b5> b5>", "1[xyC|b]2", "1L2", "1[LF|b]2"],

  trimmed: ["1:c 1 c A:b - 1:m1> m3>:2", "1A[bcD|m]2", "1A2", "1[A|m]2"],
  erased: ["1:y - 1 C 1:C C:N head:2", "1C2", "1[C|b]N2", "[1CN2|b=false]"],
  "expired-linked": ["1:q 1:q - 1:q b2>:<b3 b2> head:b2> b2>", "12", "1[L|b]2", "1F[L|b]2"],
  crossed: ["head:q> q> q>:<m2 m1>:C head head:p2> p2>:2", "[1|m]C2", "L2", "[L|m]2"],

  astral: [
    `head:${bulb} a:${balloon} a l1> a:c head:l1> ${bulb}:b2>`, `[${bulb}|b]a[${bass}|l=u]c`,
    `[${bulb}|b]a[${bass}|b,l=u][${rocket}c|b]`, `${bulb}[a${bass}|l=${bulb}][${rocket}c|b,l=${bulb}]`,
  ],
  graphemes: [
    `head:e ${woman}:${zwj} e:${acute} <b2 ${grave}:${zwj} ${grave} <l1:l2> b3>`, `[e|b][${grave}${acute}|b=${acute}]${woman}[${zwj}|l=u]${laptop}`,
    `[e|b][${grave}${e}|b=${acute}]${woman}${zwj}${laptop}`, `[e|b][${grave}${e}|b=${acute}]${woman}[${zwj}|b][${tone}|l=u]${laptop}`,
  ],
  "equivalent-names": [
    `1:y 1:y 1:x e${acute}1> ${e}2>:${e}1> ${e}2>`, `1[xy|e${acute}=e${acute},${e}=${e}]2`,
    `1[x|e${acute}=e${acute}][y|e${acute}=e${acute},${e}=${e}][A|${e}=${e}]2`,
    `1[x|e${acute}=e${acute}][e${acute}|e${acute}=e${acute},${e}=${e}][A|e${acute}=${e},${e}=${e}]2`,
  ],

  "counter-9-10": ["5 4:x 4:x l1> 4:5 <l2:N 3:l1>", "1234[x|b,l=u]5.", "1234[xN|b,l=v][5|l=v].", "123[4x|b=false][N|b][5|l=v]."],
  "actor-prefix": ["1:y 1:y c2> x:c2> 1:<c3 1:N", "1[xy|c=r]2", "1[x|c=r]yN2", "1[xyN|c=r]2"],
  "size-256": sized(73),
  "size-257": sized(74),
  "long-marks": [
    "head:N1> x90 head:x90 x90:N1> <N4 head:<N4".replaceAll("N", e.repeat(128)), `[${exes(90)}C${exes(89)}${wide}`,
    `${exes(90)}[C${exes(89)}${wide}`, `[${exes(90)}Z${wide}`,
  ],
}

test("hand-worked anchors and formatting of every fixed vector", () => {
  for (const [id, [gaps, ...shows]] of Object.entries(expected)) {
    const v = find(id), { joined, met, fresh } = byTree(v).views
    assert.equal(anchors(v), gaps, id)
    assert.deepEqual([joined, met, fresh].map(history => show(history)), shows, id)
  }
  assert.deepEqual(vectors.map(v => v.id).sort(), [...Object.keys(expected), "seeded-42"].sort())
})

test("the scoring model agrees with the tree on every operation and display", () => {
  for (const v of [...vectors, ...seeded]) {
    const model = play(v, markEdit), tree = byTree(v)
    for (const [label, history] of Object.entries(model.views)) {
      const at = `${v.id}:${label}`, [spans = []] = Object.values(markCut(history).observation.spans)
      assert.deepEqual(records(history), records(tree.views[label]), at)
      const shown = spans.map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks).sort(([a], [b]) => a < b ? -1 : 1)
        .map(([name, value]) => value.bool === true ? name : `${name}=${Object.values(value)[0]}`).join()}]` : text).join("")
      assert.equal(shown, show(tree.views[label]), at)
    }
  }
})

test("edits are valid, in bounds and one per change, and histories stay small", () => {
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const v of [...vectors, ...seeded]) {
    const { steps, views: { fresh } } = play(v, markEdit), key = v.base[0].ops[0].key
    assert.deepEqual(Object.keys(v).slice(0, 8), ["id", "base", "left", "right", "next", "late", "last", "fresh"])
    for (const { edit, before, after } of steps) {
      const [action, path, index, size] = edit, { length } = scalars(markCut(before).observation.state[key].text)
      validate("request", { op: "edit", doc: "a", do: [edit] })
      assert.ok(["mark", "unmark", "splice"].includes(action) && !key.includes("/"), v.id)
      assert.deepEqual(path, [key])
      assert.ok(action === "splice" ? index + size <= length : index <= size && size <= length, `${v.id}: ${edit}`)
      assert.ok(after.length - before.length <= 1, v.id)
    }
    assert.ok(fresh.length <= 32 && fresh.flatMap(tx => tx.ops).length <= 512, v.id)
    assert.ok(fresh.reduce((n, tx) => n + tx.bytes.length, 0) <= 16384, v.id)
    assert.ok(v.base.every(tx => ["aa", "ab", "ac"].includes(tx.actor)), v.id)
    // Someone formats live, and only one vector has canonically equal names.
    assert.ok(fresh.slice(v.base.length).some(tx => tx.ops[0].action === "markBegin") || v.id.startsWith("seeded"), v.id)
    const names = new Set(fresh.flatMap(tx => tx.ops).filter(op => op.name !== undefined).map(op => op.name))
    assert.equal(names.size - new Set([...names].map(name => name.normalize("NFC"))).size, v.id === "equivalent-names" ? 1 : 0, v.id)
  }
})

test("both authors mark, remove and type at every stage, with each setting and value", () => {
  for (const label of ["left", "right", "next", "late", "last", "fresh"]) {
    const actions = new Set(vectors.slice(0, -1).flatMap(v => [v[label]].flat(label === "left" || label === "right" ? 1 : 0)).map(edit => edit[0]))
    assert.deepEqual([...actions].sort(), ["mark", "splice", "unmark"], label)
  }
  const live = vectors.slice(0, -1).flatMap(v => [...v.left, ...v.right, v.next, v.late, v.last, v.fresh]).filter(edit => edit[0] !== "splice")
  for (const empty of [true, false]) for (const action of ["mark", "unmark"]) {
    const used = new Set(live.filter(edit => edit[0] === action && (edit[2] === edit[3]) === empty).map(edit => edit.at(-1)))
    if (action === "mark" || !empty) assert.deepEqual([...used].sort(), flags.toSorted(), `${action} ${empty}`)
  }
  const values = new Set(live.filter(edit => edit[0] === "mark").map(edit => JSON.stringify(edit[5])))
  for (const value of [{ bool: true }, { bool: false }, { null: null }, { str: "" }, { str: "null" }]) assert.ok(values.has(JSON.stringify(value)))
})

test("marks that write nothing leave two heads alone, and unseen ones are changes", () => {
  const { steps, views: { base, left, right } } = play(find("no-ops"), markEdit)
  assert.equal(markCut(base).observation.heads.length, 2)
  assert.equal(left, base)
  assert.equal(markCut(right).observation.heads.length, 1)
  const added = ({ before, after }) => after.length - before.length
  assert.deepEqual(steps.map(added), [0, 0, 1, 0, 0, 0, 1])
  assert.deepEqual(play(find("unseen"), markEdit).steps.map(added), [1, 1, 1, 1, 1, 1, 1])
  assert.ok(displays(find("unseen")).every(text => text === "12"))
})

test("live marks of exactly 256 and 257 canonical bytes, and of more than 512", () => {
  const size = tx => tx.bytes.length / 2
  for (const bytes of [256, 257]) {
    const { base, left } = play(find(`size-${bytes}`), markEdit).views
    assert.equal(size(left[base.length]), bytes)
  }
  assert.deepEqual(find("long-marks").base.map(tx => [tx.ops[0].action, size(tx) > 256]), [["makeText", true], ["markBegin", true]])
  const long = play(find("long-marks"), markEdit).steps.filter(({ edit }) => edit[0] === "mark").map(({ after }) => after.at(-1))
  assert.deepEqual(long.map(tx => [tx.actor, size(tx) > 512]), [["bb", true], ["bc", true], ["bb", true]])
})

test("vectors that look alike at the join, and differ after the same edits", () => {
  const [x, y] = ["after", "none"].map(order => byTree(find(`ends-${order}-first`)).views)
  assert.equal(show(x.joined), show(y.joined))
  assert.notEqual(show(x.met), show(y.met))
  // Each setting leads to a display of its own.
  assert.equal(new Set(flags.map(flag => displays(find(`marked-${flag}`)).at(-1))).size, 4)
})

test("vectors are reproducible over the 31-bit domain and only one depends on the seed", () => {
  assert.deepEqual(markWriteVectors(42), vectors)
  assert.deepEqual(markWriteVectors(0).slice(0, -1), vectors.slice(0, -1))
  assert.equal(markWriteVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  assert.equal(new Set(seeded.map(v => JSON.stringify(v))).size, seeded.length)
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => markWriteVectors(seed), RangeError)
})

const utf16 = (shown, index) => {
  let units = 0
  const at = shown.findIndex(op => (units += op.value.length) > index)
  return at < 0 ? shown.length : at
}
const visible = ({ shown }, index) => shown[index - 1]?.id ?? "_head"
const covered = (listed, begin) => shownOf(listed.slice(listed.indexOf(begin), listed.findIndex(op => op.begin === begin)))
// The value that a letter shows for a name, or null.
const shows = ({ listed, name }, letter) =>
  listed.filter(op => op.action === "markBegin" && op.name === name && covered(listed, op).includes(letter)).toSorted(order).at(-1)?.value ?? null
const changes = range => range.shown.slice(range.from, range.to).some(letter => shows(range, letter) !== range.value)
const undeleted = gap => gap.slice(0, (gap.findIndex(op => op.deleted) + 1 || gap.length + 1) - 1)

// Each wrong writer or reader, with vectors whose formatting alone exposes it.
const faults = [
  ["boundaries that ignore the stops", { begin: (at, range) => visible(range, range.from), end: (at, range, begin) => range.from === range.to ? begin : visible(range, range.to) }, ["toggled", "hidden", "equivalent-names"]],
  ["settings of a mark exchanged", { expands: flag => rules.expands(flag).reverse() }, ["marked-before", "marked-after", "whole-text"]],
  ["settings of a removal exchanged", { expands: (flag, action) => action === "unmark" ? rules.expands(flag).reverse() : rules.expands(flag) }, ["marked-before", "toggled", "expired-linked"]],
  ["removals that never expand", { expands: (flag, action) => action === "unmark" ? [false, false] : rules.expands(flag) }, ["marked-both", "toggled", "expired-linked"]],
  ["marks that always expand at the end", { expands: flag => [rules.expands(flag)[0], true] }, ["marked-none", "ends-after-first", "actor-prefix"]],
  ["the end at the last letter and not at a stop", { end: (at, range, begin) => range.from === range.to ? begin : visible(range, range.to) }, ["whole-text", "toggled", "hidden"]],
  ["the beginning at the last letter and not at a stop", { begin: (at, range) => visible(range, range.from) }, ["whole-text", "equivalent-names"]],
  ["the end one letter late", { end: (at, { from, to, shown }, begin) => from === to ? begin : at(Math.min(to + 1, shown.length)) }, ["marked-none", "nested", "trimmed"]],
  ["null written as false", { value: value => value ?? false }, ["values", "unseen", "no-ops"]],
  ["false taken for a removal", { value: value => value || null }, ["values", "erased", "meet-begin-first"]],
  ["only what changes the display written", { writes: changes }, ["values", "hidden", "expired-linked"]],
  ["a deleted letter ends the gap", { boundaries: gap => rules.boundaries(undeleted(gap)) }, ["erased", "crossed", "astral"]],
  ["stops inside an emptied mark", { boundaries: gap => rules.boundaries(gap).map(op => ({ ...op, begin: undefined })) }, ["empty-flags", "empty-text", "erased"]],
  ["every boundary stops", { stops: () => true }, ["marked-after", "nested", "graphemes"]],
  ["marks never move the gap", { stops: () => false }, ["marked-before", "hidden", "long-marks"]],
  ["names read by canonical equivalence", { name: name => name.normalize("NFC") }, ["equivalent-names"]],
  ["UTF-16 positions", { offset: utf16 }, ["astral", "graphemes"]],
  ["ascending siblings", { order: (a, b) => -order(a, b) }, ["marked-none", "overlap-actor"]],
  ["actor before counter", { order: (a, b) => byActor(a, b) || order(a, b) }, ["overlap-counter", "counter-9-10"]],
  ["counters compared as text", { order: (a, b) => byActor({ actor: `${a.counter}` }, { actor: `${b.counter}` }) || byActor(a, b) }, ["counter-9-10", "repeated"]],
  ["an actor below its own prefix", { order: (a, b) => a.counter - b.counter || byActor({ actor: a.actor + "~" }, { actor: b.actor + "~" }) }, ["actor-prefix"]],
]
for (const [name, rule, ids] of faults) test(`formatting exposes: ${name}`, () => {
  for (const id of ids) assert.notDeepEqual(displays(find(id), { ...rules, ...rule }), displays(find(id)), id)
})

// Wrong writers whose every display is right. Only the recorded operations differ.
const unseen = [
  ["boundaries that ignore the stops", faults[0][1], ["ends-after-first", "meet-end-first", "repeated", "crossed", "trimmed"]],
  ["the end of an emptied mark that began inside another", { crossed: () => false }, ["crossed"]],
  ["marks on no text left out", { writes: ({ from, to }) => from < to }, ["empty-flags", "empty-text", "unseen", "expired-linked"]],
  ["a mark on no text that nothing can join", { writes: () => true }, ["empty-flags", "no-ops"]],
  ["a mark that is there already left out", { writes: range => rules.writes(range) && (range.action === "unmark" || changes(range)) }, ["repeated", "unseen"]],
  ["a removal of nothing left out", { writes: range => rules.writes(range) && (range.action === "mark" || changes(range)) }, ["unseen", "trimmed", "crossed"]],
  ["settings of a mark exchanged", faults[1][1], ["overlap-actor", "size-256", "long-marks"]],
]
for (const [name, rule, ids] of unseen) test(`only operations expose: ${name}`, () => {
  for (const id of ids) {
    const v = find(id), wrong = { ...rules, ...rule }
    assert.deepEqual(displays(v, wrong), displays(v), id)
    assert.notDeepEqual(records(byTree(v, wrong).views.fresh), records(byTree(v).views.fresh), id)
  }
})
