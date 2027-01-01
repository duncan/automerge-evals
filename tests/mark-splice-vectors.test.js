import assert from "node:assert/strict"
import test from "node:test"
import { markCut, markEdit } from "../runner/mark-model.js"
import { markSpliceVectors } from "../runner/mark-splice-vectors.js"
import { validate } from "../runner/schema.js"

const vectors = markSpliceVectors(42)
const find = id => vectors.find(v => v.id === id)
const seeded = Array.from({ length: 200 }, (_, seed) => markSpliceVectors(seed).at(-1))
const flags = ["before", "after", "both", "none"]
const scalars = text => Array.from(text)
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]

// A reading and an author that share no code with the model. All insertions,
// including both ends of each mark, form a tree: each hangs from its anchor.
// List a node, then its children from the greatest operation ID down.
//
// New text follows the last stop in its gap: a beginning that expands or an end
// that does not. A mark that expands at the beginning and lies in the gap with
// both its ends is passed over, along with everything inside it. But if it began
// inside another mark passed over earlier, its own end is an end like any other.
// Without a stop, new text follows the visible scalar before the gap. Each rule
// can be replaced with a wrong one.
const byActor = (a, b) => a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0
const order = (a, b) => a.counter - b.counter || byActor(a, b)
const rules = {
  order,
  name: name => name,
  offset: (shown, index) => index,
  boundaries: gap => gap.filter(op => op.action !== "insert"),
  stops: op => op.expand === (op.action === "markBegin"),
  passed: (op, [begin, end], at) => at(begin) <= at(op) && at(op) <= at(end),
  pairs: begin => begin.expand,
  crossed: (begin, passed, at) => passed.some(pair => at(pair[0]) < at(begin) && at(begin) < at(pair[1])),
  choose: stops => stops.at(-1),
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
  const stack = ["_head"]
  while (stack.length) {
    const id = stack.pop(), node = listed.at(-1)
    if (id.id) listed.push(Object.assign(id, { deleted: deleted.has(id.id) }))
    else assert.equal(node, undefined)
    stack.push(...(children.get(id.id ?? id) ?? []).sort(rule.order))
  }
  for (const begin of listed) if (begin.action === "markBegin") Object.assign(ends.get(begin.id), { begin, name: begin.name, value: begin.value })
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
  const slots = rule.boundaries(gap, listed, rule)
  const pairs = []
  for (const end of slots) if (slots.includes(end.begin) && rule.pairs(end.begin) && !rule.crossed(end.begin, pairs, at)) pairs.push([end.begin, end])
  const stops = slots.filter(op => rule.stops(op) && !pairs.some(pair => rule.passed(op, pair, at)))
  return rule.choose(stops) ?? shown[index - 1]
}

function author(history, actor, [action, , index, count, insert], rule) {
  assert.equal(action, "splice")
  const listed = list(history, rule), shown = shownOf(listed)
  const from = rule.offset(shown, index), targets = shown.slice(from, rule.offset(shown, index + count))
  if (!targets.length && !insert) return history
  let counter = history.reduce((n, tx) => tx.ops.reduce((m, op) => Math.max(m, parseInt(op.id)), n), 0)
  let elem = anchorOf(listed, from, rule)?.id ?? "_head"
  const id = () => `${++counter}@${actor}`
  const inserts = scalars(insert).map(str => {
    const op = { id: id(), action: "insert", elem, value: { str } }
    elem = op.id
    return op
  })
  return [...history, { actor, ops: [...inserts, ...targets.map(target => ({ id: id(), action: "del", elem: target.id }))] }]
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

// The anchor of each edit that inserts: a letter, <name for the beginning of a
// mark or name> for its end, with an ordinal if the history has several.
function anchors(v, rule = rules) {
  const { steps, views: { fresh } } = byTree(v, rule), labels = new Map([["_head", "head"]])
  const named = new Map(), all = fresh.flatMap(tx => tx.ops)
  for (const [i, { id, action, name, value }] of all.entries()) {
    const label = action === "insert" ? value.str : action === "markBegin" ? `<${name}` : action === "markEnd" ? `${all[i - 1].name}>` : undefined
    if (label) named.set(label, [...named.get(label) ?? [], id])
  }
  for (const [label, ids] of named) ids.forEach((id, i) => {
    labels.set(id, ids.length === 1 ? label : label.endsWith(">") ? `${label.slice(0, -1)}${i + 1}>` : label + (i + 1))
  })
  return steps.map(({ edit, after }) => edit[4] ? labels.get(after.at(-1).ops[0].elem) : "-").join(" ")
}

const bulb = "\u{1f4a1}", clef = "\u{1d11e}", bass = "\u{1d122}", rocket = "\u{1f680}"
const woman = "\u{1f469}", laptop = "\u{1f4bb}", tone = "\u{1f3fd}", grave = "\u0300", acute = "\u0301", zwj = "\u200d", e = "\u00e9"
const letters = n => "abcdefghijklmnopqrstuvwxyz".repeat(8).slice(0, n)
const wide = `|${"\u00e9".repeat(128)}=${bulb.repeat(64)}]`
const all = "after,before,both,none"

// Worked by hand from the edits. First the anchors, in the order left, right,
// next, late, last and fresh, with - for no insertion. Then what bb sees after
// receiving right, what bc sees before last, and the end.
const expected = {
  "typed-before": ["b> <b <b b> b> C x b>", "1[BCxy|b]DA2", "1[BCLxy|b]NDA2", "1[BCLxZ|b]FDA2"],
  "typed-after": ["y 1 1 y y C x Z", "1BC[xyDA|b]2", "1BCL[xyNDA|b]2", "1BCL[xZFDA|b]2"],
  "typed-both": ["y <b <b y y C x Z", "1[BCxyDA|b]2", "1[BCLxyNDA|b]2", "1[BCLxZFDA|b]2"],
  "typed-none": ["b> 1 1 b> b> C x b>", "1BC[xy|b]DA2", "1BCL[xy|b]NDA2", "1BCL[xZ|b]FDA2"],
  "whole-text": [
    "<both none> <both none> none> C A none>", `[CA|before,both][xy|${all}][DB|after,both]`,
    `[CLA|before,both][y|${all}][NDB|after,both]`, "[CLAZ|before,both][FNDB|after,both]",
  ],
  "replace-letters": [
    "<before 2 <both 4 before> q C none>", "1[A|before]2B3[C|both]4D5", "1[A|before]N2B[L|after]3[C|both]4D5", "1[A|before]N2B[L|after]3[CZ|both]F5",
  ],

  // The link's end comes last, outside the bold, or first and inside it.
  "ends-after-first": ["l> l> head D l> - l>", "D[a|b,l=u]CAx", "DNLAx", "DFx"],
  "ends-none-first": ["l> l> head D l> - l>", "D[a|b,l=u][CA|b]x", "DN[LA|b]x", "D[F|b]x"],
  "begins-before-first": ["<p <p s> A <p - s>", "x[CA|p][a|p,s]D", "x[LAN|p]D", "xFD"],
  "begins-none-first": ["<p <p p> A <p - x", "x[CAa|p,s]D", "x[LAN|p,s]D", "xFD"],
  "meet-end-first": [
    "a <k2 e3> <k4 <k4 <k2 2 1 <k2 e3>", "[aA|e][b|k]1[c|e][GB|k]2[e|e]C[f|k]3[g|e][DE|k]4.",
    "[aA|e][b|k]1L[B|k]2N[f|k]3[g|e][DE|k]4.", "[aA|e][b|k]1L[Z|k]F[f|k]3[g|e][DE|k]4.",
  ],
  "meet-begin-first": [
    "a <k2 e3> e4> e4> <k2 2 1 <k2 e3>", "[aA|e][b|k]1[c|e][GB|e,k]2[e|e][Cf|k]3[g|e][DE|k]4.",
    "[aA|e][b|k]1L[B|e,k]2N[f|k]3[g|e][DE|k]4.", "[aA|e][b|k]1L[Z|e,k][Ff|k]3[g|e][DE|k]4.",
  ],
  "beside-none": ["P y b> 1 y D - b>", "1DPA[xyBQ|b]C2", "1DLA[yN|b]C2", "1DLAF2"],
  "beside-both": ["<b y Q 1 y D - A", "1DP[AxyBQC|b]2", "1DL[AyNC|b]2", "1DL[AF|b]2"],

  "expired-flags": ["1 2 3 none> none> 3 2 1 1 none> B Z", "1IA2HB3CG4DE5", "1N2HB3CG4LD5", "1N2HBZFD5"],
  "expired-linked": ["l> l> A head l> l>", "1[CA|b]2", "L[AN|b]2", "L[F|b]2"],
  "crossed-out": ["<p s> - <p - s>", "1[AX|p]C2", "1[L|p]C2", "1F2"],
  "crossed-in": ["<p p> - <p - 1", "1[AX|p,s]C2", "1[L|p,s]C2", "1F2"],
  "crossed-twice": ["<q q> - <q - q>", "1[AX|p,q]C2", "1[L|p,q]C2", "1F2"],
  "erased-inside": ["<p <p p> - <p <p", "1[CA|p]2", "1[A|p]N2", "1[F|p]2"],
  trimmed: [
    "1 none> <both e e <both none> 1 I G I <both", "1IA[b|none]HB2[CGeDE|both]3", "1INHB2[CGLDE|both]3", "1IZ[F|both]3",
  ],
  "deleted-anchors": ["<b b> b> <b A b - W", "W[DAabY|b]BC1", "W[DANL|b]BC1", "WF1"],

  repeated: [
    "b2> b3> b6> d d b6> b3> b2> 1 - b3> 3", "1[aIA|b]2[bHB|b]3[c|b]CG4[dDE|b]5",
    "1N2[B|b]3[c|b]CG4[dDE|b]5", "1N2[Z|b]3F4[dDE|b]5",
  ],
  "unmarked-tail-none": ["b2> b head C b2> b2> Z", "D[abC|b]cd[A|b]1", "D[abCNLA|b]1", "D[abCNZF|b]1"],
  "unmarked-tail-after": ["d b head C d N Z", "D[abC|b]cdA1", "D[abCN|b]LA1", "D[abCNZF|b]1"],
  holes: [
    "<b2 2 <b4 4 b5> c b b2> <b2 4 - 3", "[1|b]Aa[I2B|b]bH[3|b]CcG[4D|b]d[E5|b]",
    "[1|b]N[I2B|b]bH[3|b]CcG[4LDE5|b]", "[1|b]N[I2B|b]bH[3F4LDE5|b]",
  ],
  "nested-values": ["<c3 a c3> head B b - N", "D[aB|c=r][bc|c=b][Ad|c=][Ce|c=r]", "D[aBN|c=r][L|c=b][Ce|c=r]", "D[aBNFCe|c=r]"],
  "hidden-mark": ["b1> 1 <b2 b1> 2 1 b1> <b2", "C1BxyDA2", "C1LBDA2N", "F"],
  values: ["<v1 2 <v3 c v2> v1> 2 E <v1 <v3", "1[Aa|v=false]G2B[b|v=]E3CcD4", "1[Aa|v=false]G2NELC4", "1[Z|v=false]G2NELF4"],

  "empty-ranges": ["none> none> C A D - none>", "[1|none]CDA2", "[1|none]CDLAN2", "[1|none]F2"],
  "empty-text": ["head head head A - - head", "DCA", "AN", "F"],
  "no-ops": ["- l> - - - - - l>", "1[x|b,l=u][A|b]2", "1[A|b]2", "1[F|b]2"],

  astral: [
    `${bulb} l> a l> head L ${acute}`, `[${bulb}${clef}|b]a${bass}Ac`, `L[${clef}|b]a${bass}${rocket}c`, `Le${acute}F${rocket}c`,
  ],
  graphemes: [
    "b> <l <l b> head -", `[e|b]${grave}${woman}[${zwj}|l=u]${laptop}`,
    `[e|b]${e}${grave}${woman}[${tone}${zwj}|l=u]${laptop}`, `e${acute}${grave}${woman}[${tone}|l=u]${laptop}`,
  ],
  "equivalent-names": [
    `${e}> ${e}> ${e}> ${e}> ${acute}1 1 ${e}>`, `1[x|e${acute}=e${acute},${e}=${e}][e${acute}${e}A|e${acute}=e${acute}]2`,
    `1[x|e${acute}=e${acute},${e}=${e}][${e}e${acute}A|e${acute}=e${acute}]2`, `1Z[Fe${acute}A|e${acute}=e${acute}]2`,
  ],

  "counter-9-10": ["l> l> 4 C l> 4", "1234[x|b,l=u][CA|b]5.", "1234N[L|b]5.", "1234F."],
  "actor-prefix": ["b> 1 b> 1 b> b> D b>", "1BD[x|b]AC2", "1BD[x|b]NL2", "1BDZF2"],
  "paste-256": ["X X X C - L", `1[XC${letters(154)}|b]2`, `1[XNL${letters(154)}|b]2`, "1[XNLF|b]2"],
  "paste-257": ["b> b> b> C - L", `1[X|b]C${letters(156)}2`, `1[X|b]NL${letters(156)}2`, "1[X|b]NLF2"],
  "long-base": ["x180 x90 head x180 - N", `[${"x".repeat(90)}C${"x".repeat(89)}A${wide}`, `N[LA${wide}`, "NF"],
}

test("hand-worked anchors and formatting of every fixed vector", () => {
  for (const [id, [gaps, ...shows]] of Object.entries(expected)) {
    const v = find(id), { joined, met, fresh } = byTree(v).views
    assert.equal(anchors(v), gaps, id)
    assert.deepEqual([joined, met, fresh].map(history => show(history)), shows, id)
  }
  assert.deepEqual(vectors.map(v => v.id).sort(), [...Object.keys(expected), "seeded-42"].sort())
})

test("the scoring model agrees with the tree on every anchor, deletion and display", () => {
  const ops = history => history.map(tx => tx.ops.map(op => [op.id, op.elem, op.value?.str]))
  for (const v of [...vectors, ...seeded]) {
    const model = play(v, markEdit), tree = byTree(v)
    for (const [label, history] of Object.entries(model.views)) {
      const at = `${v.id}:${label}`, [spans = []] = Object.values(markCut(history).observation.spans)
      assert.deepEqual(ops(history), ops(tree.views[label]), at)
      const shown = spans.map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks).sort(([a], [b]) => a < b ? -1 : 1)
        .map(([name, value]) => value.bool === true ? name : `${name}=${Object.values(value)[0]}`).join()}]` : text).join("")
      assert.equal(shown, show(tree.views[label]), at)
    }
  }
})

test("edits are valid splices in bounds, and histories stay small", () => {
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const v of [...vectors, ...seeded]) {
    const { steps, views: { fresh } } = play(v, markEdit), key = v.base[0].ops[0].key
    assert.deepEqual(Object.keys(v).slice(0, 8), ["id", "base", "left", "right", "next", "late", "last", "fresh"])
    for (const { edit, before } of steps) {
      const [, path, index, count] = edit, { length } = scalars(markCut(before).observation.state[key].text)
      validate("request", { op: "edit", doc: "a", do: [edit] })
      assert.deepEqual([edit[0], path], ["splice", [key]])
      assert.ok(index + count <= length, `${v.id}: ${edit}`)
    }
    assert.ok(fresh.length <= 32 && fresh.flatMap(tx => tx.ops).length <= 512, v.id)
    assert.ok(fresh.reduce((n, tx) => n + tx.bytes.length, 0) <= 8192, v.id)
    // The marks come first, from actors who write nothing later.
    assert.ok(v.base.some(tx => tx.ops[0].action === "markBegin"), v.id)
    assert.ok(v.base.every(tx => ["aa", "ab", "ac"].includes(tx.actor)) && !key.includes("/"), v.id)
    const names = new Set(v.base.flatMap(tx => tx.ops).filter(op => op.name !== undefined).map(op => op.name))
    assert.ok(!names.has(""), v.id)
    assert.equal(names.size - new Set([...names].map(name => name.normalize("NFC"))).size, v.id === "equivalent-names" ? 1 : 0, v.id)
  }
})

test("bases keep two heads, and empty splices leave them alone", () => {
  const two = vectors.filter(v => markCut(v.base).observation.heads.length === 2).map(v => v.id)
  assert.deepEqual(two.filter(id => id !== "seeded-42"), [
    "ends-after-first", "ends-none-first", "begins-before-first", "begins-none-first", "meet-end-first", "meet-begin-first",
    "beside-none", "beside-both", "deleted-anchors", "no-ops", "counter-9-10",
  ])
  const { steps, views: { base, right } } = play(find("no-ops"), markEdit)
  assert.equal(right, base)
  assert.deepEqual(steps.map(({ before, after }) => after.length - before.length), [0, 1, 0, 0, 0, 1, 0, 1])
})

test("changes of more than 256 canonical bytes in a base and in a live paste", () => {
  const size = tx => tx.bytes.length / 2
  for (const bytes of [256, 257]) {
    const { base, left } = play(find(`paste-${bytes}`), markEdit).views
    assert.equal(size(left[base.length]), bytes)
  }
  assert.ok(find("long-base").base.every(tx => size(tx) > 256))
})

test("vectors that look alike before anyone types, and differ after", () => {
  for (const [a, b] of [["ends-after-first", "ends-none-first"], ["begins-before-first", "begins-none-first"], ["meet-end-first", "meet-begin-first"]]) {
    const [x, y] = [a, b].map(id => displays(find(id)))
    assert.equal(x[0], y[0])
    assert.notDeepEqual(x, y)
  }
  // Settings never move the text itself.
  const plain = id => displays(find(id)).map(line => line.replaceAll(/[[\]]|\|b/g, ""))
  for (const flag of flags) assert.deepEqual(plain(`typed-${flag}`), plain("typed-none"))
  assert.equal(new Set(flags.map(flag => displays(find(`typed-${flag}`)).at(-1))).size, 4)
})

test("vectors are reproducible over the 31-bit domain and only one depends on the seed", () => {
  assert.deepEqual(markSpliceVectors(42), vectors)
  assert.deepEqual(markSpliceVectors(0).slice(0, -1), vectors.slice(0, -1))
  assert.equal(markSpliceVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  assert.equal(new Set(seeded.map(v => JSON.stringify(v))).size, seeded.length)
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => markSpliceVectors(seed), RangeError)
})

// Each wrong rule, with vectors whose formatting alone must expose it.
const utf16 = (shown, index) => {
  let units = 0
  const at = shown.findIndex(op => (units += op.value.length) > index)
  return at < 0 ? shown.length : at
}
// Leave out the boundaries of some marks when looking for a stop.
const only = keep => ({ boundaries: (gap, listed, rule) => {
  const begins = listed.filter(op => op.action === "markBegin")
  return rules.boundaries(gap).filter(op => keep(op.begin ?? op, begins, listed))
} })
const covered = (begin, listed) => shownOf(listed.slice(listed.indexOf(begin), listed.findIndex(op => op.begin === begin)))
const newest = name => only((mark, begins) => !begins.some(other => name(other.name) === name(mark.name) && order(other, mark) > 0))
const faults = [
  ["marks never move the gap", { stops: () => false }, ["typed-none", "typed-before", "ends-after-first", "expired-linked"]],
  ["beginnings never stop", { stops: op => op.action === "markEnd" && !op.expand }, ["typed-before", "begins-none-first", "nested-values"]],
  ["ends never stop", { stops: op => op.action === "markBegin" && op.expand }, ["typed-none", "trimmed", "holes"]],
  ["settings of the two edges exchanged", { stops: op => op.expand === (op.action === "markEnd") }, ["typed-before", "typed-after", "whole-text"]],
  ["every boundary stops", { stops: () => true }, ["typed-after", "ends-none-first", "expired-linked"]],
  ["every end stops", { stops: op => op.expand || op.action === "markEnd" }, ["typed-after", "beside-both"]],
  ["the first stop", { choose: stops => stops[0] }, ["repeated", "meet-begin-first"]],
  ["stops inside a mark that is passed over", { passed: () => false }, ["expired-flags", "empty-text"]],
  ["only the two ends passed over, not what lies between", { passed: (op, pair) => pair.includes(op) }, ["crossed-in"]],
  ["a mark passed over drops every earlier stop", { passed: (op, [, end], at) => at(op) <= at(end) }, ["erased-inside", "empty-ranges"]],
  ["every mark in the gap passed over", { pairs: () => true }, ["expired-linked"]],
  ["a deleted letter ends the gap", { boundaries: gap => rules.boundaries(gap.slice(0, (gap.findIndex(op => op.deleted) + 1 || gap.length + 1) - 1)) }, ["trimmed", "deleted-anchors", "expired-linked"]],
  ["marks without visible text ignored", only((mark, begins, listed) => covered(mark, listed).length), ["expired-linked", "no-ops"]],
  ["removals ignored", only(({ value }) => value !== null), ["holes", "unmarked-tail-none"]],
  ["false and empty values ignored", only(({ value }) => value), ["values", "nested-values"]],
  ["only the newest mark of a name", newest(name => name), ["repeated", "holes", "values"]],
  ["only the newest of canonically equal names", newest(name => name.normalize("NFC")), ["equivalent-names"]],
  ["names read by canonical equivalence", { name: name => name.normalize("NFC") }, ["equivalent-names"]],
  ["UTF-16 positions", { offset: utf16 }, ["astral", "graphemes"]],
  ["ascending siblings", { order: (a, b) => -order(a, b) }, ["typed-none", "ends-none-first"]],
  ["actor before counter", { order: (a, b) => byActor(a, b) || order(a, b) }, ["counter-9-10", "meet-end-first"]],
  ["counters compared as text", { order: (a, b) => byActor({ actor: `${a.counter}` }, { actor: `${b.counter}` }) || byActor(a, b) }, ["counter-9-10"]],
  ["an actor below its own prefix", { order: (a, b) => a.counter - b.counter || byActor({ actor: a.actor + "~" }, { actor: b.actor + "~" }) }, ["actor-prefix"]],
]
for (const [name, rule, ids] of faults) test(`formatting exposes: ${name}`, () => {
  for (const id of ids) assert.notDeepEqual(displays(find(id), { ...rules, ...rule }), displays(find(id)), id)
})

test("recorded anchors expose a wrong gap that nobody can see", () => {
  const passed = { ...rules, crossed: () => false }, crossed = find("crossed-twice")
  assert.deepEqual(displays(crossed, passed), displays(crossed))
  assert.notEqual(anchors(crossed, passed), anchors(crossed))
  // A mark that an unmark covers completely shows nowhere.
  const winning = (mark, begins, listed) => covered(mark, listed).some(op => !begins.some(other =>
    other.name === mark.name && order(other, mark) > 0 && covered(other, listed).includes(op)))
  const rule = { ...rules, ...only(winning) }, v = find("hidden-mark")
  assert.deepEqual([displays(v, rule).at(-1), displays(v, rule)[1]], [displays(v).at(-1), displays(v)[1]])
  assert.notEqual(anchors(v, rule), anchors(v))
})
