import assert from "node:assert/strict"
import test from "node:test"
import { markGroupVectors } from "../runner/mark-group-vectors.js"
import { markCut, markEdit, markGroupEdit } from "../runner/mark-model.js"
import { frameMarkedInputs } from "../runner/mark-splices.js"
import { validate } from "../runner/schema.js"

const vectors = markGroupVectors(42)
const find = id => vectors.find(v => v.id === id) ?? assert.fail(id)
const seeded = Array.from({ length: 100 }, (_, seed) => markGroupVectors(seed).at(-1))
const scalars = text => Array.from(text)
const groupsOf = v => [...v.left, ...v.right, v.next, v.late, v.last, v.fresh]

// A reading and an author that share no code with the model. All insertions,
// including both ends of each mark, form a tree: each hangs from its anchor.
// List a node, then its children from the greatest operation ID down. The
// operations of an unfinished group are in the tree, which is read again for
// every edit.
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
const counters = history => history.map(tx => tx.ops.map(op => parseInt(op.id)))
const rules = {
  order,
  // The changes to write for one group, the edits in each, the view for an edit
  // and what of the operations to keep.
  parts: group => [group],
  edits: group => group,
  view: (history, pending) => [...history, pending],
  finish: ops => ops,
  counter: history => Math.max(0, ...counters(history).flat()),
  keepEmpty: false,
  boundaries: gap => gap.filter(op => op.action !== "insert"),
  stops: op => op.expand === (op.action === "markBegin"),
  crossed: (begin, passed, at) => passed.some(pair => at(pair[0]) < at(begin) && at(begin) < at(pair[1])),
  writes: (from, to, expand) => from < to || expand.includes(true),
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
const plain = history => shownOf(list(history, rules)).map(op => op.value).join("")

// Each visible scalar with its marks by name, in one line: plain text, and
// [text|name,name=value] for what is marked. True values are left out.
function show(history, rule = rules) {
  const open = new Set(), runs = []
  for (const op of list(history, rule)) {
    if (op.action === "markBegin") open.add(op)
    else if (op.action === "markEnd") open.delete(op.begin)
    else if (!op.deleted) {
      const marks = [...Map.groupBy(open, ({ name }) => name)].map(([name, same]) => [name, same.toSorted(rule.order).at(-1).value])
        .filter(([, value]) => value !== null).sort(([a], [b]) => a < b ? -1 : 1)
        .map(([name, value]) => value === true ? name : `${name}=${value}`).join()
      if (runs.at(-1)?.[1] === marks) runs.at(-1)[0] += op.value
      else runs.push([op.value, marks])
    }
  }
  return runs.map(([text, marks]) => marks ? `[${text}|${marks}]` : text).join("")
}

function anchorOf(listed, index, rule, pending) {
  const shown = shownOf(listed), at = op => listed.indexOf(op)
  const gap = listed.slice(index ? at(shown[index - 1]) + 1 : 0, index < shown.length ? at(shown[index]) : listed.length)
  const slots = rule.boundaries(gap, pending), pairs = []
  for (const end of slots) if (slots.includes(end.begin) && end.begin.expand && !rule.crossed(end.begin, pairs, at)) pairs.push([end.begin, end])
  const stops = slots.filter(op => rule.stops(op) && !pairs.some(pair => at(pair[0]) <= at(op) && at(op) <= at(pair[1])))
  return (stops.at(-1) ?? shown[index - 1])?.id ?? "_head"
}

// The edits of a group and the operations that each one adds.
function plan(history, actor, group, rule) {
  const pending = { actor, ops: [] }, first = rule.counter(history) + 1
  return rule.edits(group).map(([action, , index, size, ...rest]) => {
    const before = pending.ops.length
    const view = position => anchorOf(list(rule.view(history, pending), rule), position, rule, pending)
    const add = op => pending.ops.push({ id: `${first + pending.ops.length}@${actor}`, ...op }) && pending.ops.at(-1).id
    if (action === "splice") {
      const targets = shownOf(list(rule.view(history, pending), rule)).slice(index, index + size)
      let elem = view(index)
      for (const str of scalars(rest[0])) elem = add({ action: "insert", elem, value: { str } })
      for (const { id } of targets) add({ action: "del", elem: id })
    } else {
      const expand = [["before", "both"].includes(rest.at(-1)), ["after", "both"].includes(rest.at(-1))]
      if (rule.writes(index, size, expand)) {
        // A mark does not move a letter, so both positions are in the same text.
        const from = view(index), to = view(size), value = action === "mark" ? rest[1] : { null: null }
        const begin = add({ action: "markBegin", elem: from, name: rest[0], value, expand: expand[0] })
        add({ action: "markEnd", elem: index === size ? begin : to, expand: expand[1] })
      }
    }
    return pending.ops.slice(before)
  })
}
function author(history, actor, group, rule) {
  for (const part of rule.parts(group)) {
    const ops = rule.finish(plan(history, actor, part, rule).flat())
    if (ops.length || rule.keepEmpty) history = [...history, { actor, ops }]
  }
  return history
}

// Every history in which someone authors or joins.
function play(v, edit, visit = () => {}) {
  const [bb, bc] = [v.leftActor ?? "bb", v.rightActor ?? "bc"]
  const by = (history, actor, ...groups) => groups.reduce((before, group) => {
    const after = edit(before, actor, group)
    visit({ group, actor, before, after })
    return after
  }, history)
  const meet = (a, b) => [...a, ...b.filter(tx => !a.includes(tx))]
  const left = by(v.base, bb, ...v.left), right = by(v.base, bc, ...v.right)
  const joined = meet(left, right), next = by(joined, bb, v.next), late = by(right, bc, v.late)
  const met = meet(late, next), last = by(met, bc, v.last), fresh = by(last, bb, v.fresh)
  return { base: v.base, left, right, joined, next, late, met, last, fresh }
}
const byTree = (v, rule) => play(v, (history, actor, group) => author(history, actor, group, { ...rules, ...rule }))
const byModel = (v, visit) => play(v, markGroupEdit, visit)
const displays = (v, rule) => Object.values(byTree(v, rule)).map(history => show(history, { ...rules, ...rule }))
// What decides the bytes of a change, whoever wrote the record.
const records = history => history.map(tx => [tx.actor, tx.ops.map(({ id, action, elem, name, value, expand }) =>
  [id, action, elem, name, value && Object.values(value)[0], expand])])

// What each edit follows: a letter, <name for the beginning of a mark or name>
// for its end, with an ordinal in order of writing if there are several. A mark
// gives the anchors of its beginning and its end, as in 1:y. Each deletion adds
// a minus and its letter. Edits without effect are dots, and | parts groups.
function anchors(v, label) {
  const own = byTree(v)[label].slice(v.base.length), all = [...v.base, ...own].flatMap(tx => tx.ops)
  const named = new Map(), labels = new Map([["_head", "head"]])
  for (const [i, { id, action, name, value }] of all.entries()) {
    const text = action === "insert" ? value.str : action === "markBegin" ? `<${name}` : action === "markEnd" ? `${all[i - 1].name}>` : undefined
    if (text) named.set(text, [...named.get(text) ?? [], id])
  }
  for (const [text, ids] of named) ids.forEach((id, i) => {
    labels.set(id, ids.length === 1 ? text : text.endsWith(">") ? `${text.slice(0, -1)}${i + 1}>` : text + (i + 1))
  })
  let history = v.base
  return v[label].map(group => {
    const actor = label === "left" ? v.leftActor ?? "bb" : v.rightActor ?? "bc", parts = plan(history, actor, group, rules)
    history = author(history, actor, group, rules)
    return parts.map(ops => {
      const anchor = op => labels.get(op.elem)
      if (ops[0]?.action === "markBegin") return ops.map(anchor).join(":")
      return ops.filter(op => op.action === "insert").slice(0, 1).map(anchor).join("") +
        ops.filter(op => op.action === "del").map(op => `-${anchor(op)}`).join("") || "."
    }).join(" ")
  }).join(" | ")
}

const bulb = "\u{1f4a1}", balloon = "\u{1f388}", clef = "\u{1d11e}", bass = "\u{1d122}", rocket = "\u{1f680}"
const woman = "\u{1f469}", laptop = "\u{1f4bb}", tone = "\u{1f3fd}", grave = "\u0300", acute = "\u0301", zwj = "\u200d"
const e = "\u00e9", d = `e${acute}`, all = "after,before,both,none"
const long = "v".repeat(256), full = n => `[${"x".repeat(n)}|bold=${long},link=${long}]`
const sized = n => {
  const text = Array.from({ length: n }, (_, i) => String.fromCharCode(97 + i % 26)).join("").replace("b", "")
  return ["1:X X -b1", "X head:1", `1[X${text}|b]2`, `1[X${text}|b]C2`, "1[XN|b]2", "1[XN|b]L2", "1GL2"]
}

// Worked by hand from the edits: the anchors of left and of right, then what bb
// sees after left, after receiving right and after next, what bc sees before
// last, and the end.
const expected = {
  "mark-type": [
    "a:b <b", "a head:a", "a[Xb|b]", "[a|i]Z[Xb|b]", "[a|i]Z[N|b]X[b|b]", "[aZ|i][N|b,i][X|i][bL|b,i]", "[a|i]Z[Nf|b][bL|b,i][k|b]",
  ],
  "type-mark": ["a X:b", "a head:a", "aX[b|b]", "[a|i]ZX[b|b]", "[a|i]ZNX[b|b]", "[aZNX|i][bL|b,i]", "[a|i]ZNf[bL|b,i][k|b]"],
  "delete-link": ["-b a:c", "b", "a[c|l=u]", "a[Xc|l=u]", "[aN|b][Xc|l=u]", "[aN|b]L[Xc|l=u]", "[N|b]Lk[c|l=u]."],
  "link-delete": ["b:c -b", "b", "a[c|l=u]", "aX[c|l=u]", "[aN|b]X[c|l=u]", "[aN|b]LX[c|l=u]", "[N|b]Lk[c|l=u]."],
  "replace-marked": ["head:a <b-a", "a", "[X|b]b", "[X|b]Zb", "[XN|b]Zb", "[XN|b][b|i]", "[k|b,i][m|b]"],
  "delete-marked": ["head:a -a head", "a", "Xb", "XZb", "XNZb", "XN[b|i]", "[k|i]m"],
  "mark-unmark": ["head:a head:a", "b", "ab", "abZ", "a[NM|b]bZ", "a[NM|b][L|b,i][b|i]Z", "a[FL|b,i][bG|i]Z"],
  "unmark-mark": ["head:a head:b1>", "b", "[a|b]b", "[a|b]bZ", "[aNM|b]bZ", "[a|b][LNM|b,i][b|i]Z", "[a|b][FM|b,i][bG|i]Z"],
  "erased-mark": ["a a:X -X", "a", "ab", "a[Z|b]b", "aM[Z|b]Nb", "aMLNb", "ML[k|i]NbF"],
  "erased-mark-both": ["a a:X -X", "a", "ab", "a[Z|b]b", "a[MZN|b]b", "aL[MN|b]b", "L[M|b][k|b,i][N|b]bF"],
  "link-against-bold": [
    "head:a l>", "head:a a", "[a|l=u]Ax", "[aC|b,l=u]Ax", "[aC|b,l=u][N|b]Ax", "[aCL|b,k,l=u][N|b]Ax", "[F|i,k][CL|b,k][N|b]Ax",
  ],
  "bold-against-link": [
    "head:a a", "head:a l>", "[aA|b]x", "[aA|b,l=u][C|b]x", "[aA|b,l=u][NC|b]x", "[aA|b,k,l=u][NCL|b,k]x", "[F|i,k][ANCL|b,k]x",
  ],
  "clear-first": ["a a:X", "head:b", "[aX|b]b", "a[X|b]b", "a[XN|b,i]b", "a[L|b][XN|b,i][b|b]", "L[XN|i]F"],
  "clear-last": ["a a:X", "b head:b", "[aX|b]b", "aXb!?", "a[XN|i]b!?", "a[L|b][XN|b,i][b|b]!?", "L[XN|i]F!?"],
  "two-ends": [
    "1:a 1:l> 2:b <p:p>", "a 2", "1[a|b,l=u]2[b|p,r]3", "1[a|b,l=u]Y2[Zb|p,r]3", "1[a|b,l=u][N|b]Y2[M|p][Zb|p,r]3",
    "1[aL|b,l=u][NY2|b][M|b,p][Z|b,p,r][b|p,r]3", "1[aLFY2|b][M|b,p][Z|b,p,r][b|p,r][3|b]",
  ],
  "two-starts": [
    "x:a <p", "x:a x", "x[Aa|p]", "xC[Aa|p,s]", "xC[N|p,s][A|p][a|p,s]", "x[C|s]L[N|p,s][A|p][a|p,s]", "[C|s]L[FN|p,s][A|p]k",
  ],
  "same-name": [
    "1:a <c1:a 2:b <c3:b 3:c 3:c5> 4:d 4:c7>", "d c b a", "1[a|c=b]2[b|c=b]3[c|c=b]4[d|c=b]5", "1[aA|c=b]2[b|c=b]B3[c|c=b]C4[d|c=b]D5",
    "1[vaA|c=b]2[x|c=r][b|c=b][y|c=r]B3[cz|c=b]C4[d|c=b]wD5",
    "[1vaA2x|c=g][b|c=b][yB3|c=g][cz|c=b][C4|c=g][d|c=b][wD5|c=g].", "1vaA2x[Fy|c=r]B3czC4dwD5.",
  ],
  adjacent: ["head:a b1>:b", "a head", "[ab|b]", "Y[aZb|b]", "Y[a|b]N[Zb|b]M", "[YaNZbL|b]M", "[Ya|b]N[FbL|b]M"],
  "empty-marks": ["a:<b . a", "a a:Z", "aXb", "aX[Z|b]b", "aX[NZ|b]b", "aX[NZ|b]bLM", "[aXkbLM|b]F"],
  "empty-text": ["head:<b1 head head:A", "head head:C", "[A|b]", "[A|b]C", "CN", "N", "[kF|b]"],
  "all-empty": [
    ". . . | . l> .", ". .", "1[x|b,l=u][A|b]2", "1[x|b,l=u][A|b]2", "1[x|b,l=u][A|b]2", "1[x|b,l=u,m][A|b]2", "1F[x|b,l=u,m][A|b]2",
  ],
  repeated: ["1:x 1:x head:1 b3>:x", "x", "1[x|b]2", "1[x|b]C2", "1[xM|b]C2", "1[x|b]MC2", "1[F|b][C|i]2"],
  unseen: ["head:2 head:2 1:<b3", "1", "12", "1C2", "1C2", "12", "1kF"],
  emptied: ["head:b -a-b m>", "b head", "Yc", "ZYXc", "Z[YN|m]Xc", "Z[YN|m]c", "[Zk|m]Fc"],
  "erased-slots": ["head:q> q> q>:A", "q> q>:C", "[1A|m]2", "[1A|m]C2", "[1AN|m,q][C|q]2", "[1LAN|m,q]2", "[1k|q][F|m,q]2"],
  "live-positions": [
    "-a head:c d d:Y", "d head:a", "[bc|b]d[XY|i]", "[bc|b]d[XY|i]Z", "[bc|b]dNXY", "[dNXY|b]", "[NXY|b=false][k|b=false,i][F|b,i]",
  ],
  aliases: ["<b . -x", "b> C", "1[Ay|b]2", "1[Ay|b]CD2", "1[Ay|b]2", "[1|i][Ay|b]2", "1[Ay|b]2km"],
  "whole-text": [
    "head:y <before:before> <before:before> <both:before>", "y head", `[xy|${all}]`, `C[xy|${all}]D`,
    `C[M|before,both][xy|${all}][N|after,both]D`, "C[M|both][xy|after,both,none][N|after,both]D", "[C|r][F|both,r][xyN|after,both]D",
  ],
  "unmark-flags": [
    "1:a 2:b 3:c 4:d", "a b c d", "[1|b]a[2|b]b[3|b]c[4|b]d[5|b]", "[1|b]a[A2|b]b[B3|b]c[C4|b]d[D5|b]",
    "[1|b]a[wA2|b]bx[B3|b]cy[C4|b]d[zD5|b]", "[1|b]a[wA2|b]bx[B3|b]cy[C4|b]d[zD|b]5L", "[1FwA2xB3cyC4|b]d[zD|b]5L",
  ],
  values: [
    "head:a head:b b:c c:d", "a:d v>", "[ab|v=false][c|v=][d|v=null]", "[ab|v=false][c|v=][d|v=null]C",
    "[a|v=false]bc[Nd|v=null]C", "[a|v=]bc[Nd|v=null]C", "FakNdC",
  ],
  sixteen: [
    "0 1 2 3 4 5 6 7 0:a 1:b 2:c 3:d 4:e 5:f 6:g 7:h", ". . . . . . . . . . . . . . . 4",
    "0[a|m]1[b|m]2[c|m]3[d|m]4[e|m]5[f|m]6[g|m]7[h|m]89", "0[a|m]1[b|m]2[c|m]3[d|m]4[e|m]R5[f|m]6[g|m]7[h|m]89",
    "0a1[b|m]2[c|m]3[d|m]4[e|m]R5[f|m]6[g|m]7[h|m]89", "0a1[b|m]2[c|m]3[d|m]4[e|m]R5[f|m]6[g|m]7[h|m]89xxxxxxxx",
    "[0a1|k][b|k,m][2|k][c|k,m][3|k][d|k,m]4[e|m]R",
  ],
  "long-input": ["-Z m10>", "m1> <m11:m10>", "[a|m][b|m=red]L", "aRbL", "aR[bLN|m=g]", "R[bLN|m=g]", "[L|m=y][NF|m=g]"],
  "hidden-budget": [
    "head:x225 head:bold> -x225", "x225 head:x1", full(224), `[x|link=${long}]${full(223)}C`, `[x|link=${long}]${full(223)}N`,
    `[x|link=${long}]${full(223)}[N|bold]`, `${full(123)}[FN|bold]`,
  ],
  astral: [
    `head ${clef}:${bulb} ${bulb} a:${balloon}`, `a-${balloon} a:${bass}`, `${clef}[${bulb}${rocket}|b]a[${balloon}|l=u]c`,
    `${clef}[${bulb}${rocket}|b]a[${bass}|b,l=u]c`, `${clef}[${bulb}${d}|b]a[${bass}|b,l=u]c`,
    `[${clef}|l=u][${bulb}${d}L|b,l=u]a[${bass}|b,l=u]c`, `[${bulb}e|b][L|b,l=u]a[${balloon}|b,l=u]c`,
  ],
  graphemes: [
    `head:e b>-${acute} ${woman}:${zwj}`, `e:${acute} ${laptop}`, `[e|b]${grave}${woman}[${zwj}|l=u]${laptop}`,
    `[e|b]${grave}${woman}[${zwj}|l=u]${laptop}${tone}`, `[e|b]${e}${grave}${tone}`, `e${e}${grave}[${zwj}|l=u]${tone}`, `[e${e}|b]${tone}${laptop}`,
  ],
  "equivalent-names": [
    `1:y 1:${e}>`, "y 1", `1[xy|${d}=${d},${e}=${e}]2`, `1[B|${d}=${d}][xy|${d}=${d},${e}=${e}]A2`,
    `1[Bx|${d}=${d}][${e}y|${d}=${d},${e}=${e}]A2`, `1[B${d}|${d}=${d},${e}=${d}][x|${d}=${d}][${e}y|${d}=${d},${e}=${e}]A2`,
    `1[B${e}|${e}=${d}][x|${d}=${e}][${e}y|${e}=${e}]A`,
  ],
  "counter-9-10": [
    "5 4:x", "4:x x", "1234[x|l=u]5.", "1234[xC|b,l=u]5.", "1234[C|b,l=u][N|b]5.", "1234[C|b,l=u][L|b,l][N|b]5.", "[C|l=u][L|l]F5.",
  ],
  "actor-prefix": [
    "1:y c>", "1:y c>", "1[xy|c=r]A2", "1[xy|c=r][A|c=b]C2", "[1N|k][xy|c=r]AC2", "[1N|k][x|c=r]LyAC2", "[1N|k][x|c=r][FAk|c=g]C2",
  ],
  "size-256": sized(117),
  "size-257": sized(118),
}

test("hand-worked anchors and formatting of every fixed vector", () => {
  for (const [id, [left, right, ...shows]] of Object.entries(expected)) {
    const v = find(id), views = byTree(v)
    assert.deepEqual([anchors(v, "left"), anchors(v, "right")], [left, right], id)
    assert.deepEqual(["left", "joined", "next", "met", "fresh"].map(label => show(views[label])), shows, id)
  }
  assert.deepEqual(vectors.map(v => v.id).sort(), [...Object.keys(expected), "seeded-42"].sort())
})

test("the scoring model agrees with the tree on every operation and display", () => {
  for (const v of [...vectors, ...seeded]) {
    const tree = byTree(v)
    for (const [label, history] of Object.entries(byModel(v))) {
      const at = `${v.id}:${label}`, [spans = []] = Object.values(markCut(history).observation.spans)
      assert.deepEqual(records(history), records(tree[label]), at)
      const shown = spans.map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks).sort(([a], [b]) => a < b ? -1 : 1)
        .map(([name, value]) => value.bool === true ? name : `${name}=${Object.values(value)[0]}`).join()}]` : text).join("")
      assert.equal(shown, show(tree[label]), at)
    }
  }
})

test("groups are valid requests of 1 to 16 edits in bounds, and histories stay small", () => {
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const v of [...vectors, ...seeded]) {
    const key = v.base[0].ops[0].key
    assert.deepEqual(Object.keys(v).slice(0, 8), ["id", "base", "left", "right", "next", "late", "last", "fresh"])
    assert.ok(!key.includes("/"), v.id) // automerge#1740
    const { fresh } = byModel(v, ({ group, before, after }) => {
      validate("request", { op: "edit", doc: "a", do: group })
      assert.ok(group.length >= 1 && group.length <= 16 && after.length - before.length <= 1, v.id)
      const text = scalars(plain(before))
      for (const [action, path, index, size, insert] of group) {
        assert.ok(["mark", "unmark", "splice"].includes(action), v.id)
        assert.deepEqual(path, [key])
        assert.ok(action === "splice" ? index + size <= text.length : index <= size && size <= text.length, `${v.id}: ${action} ${index}`)
        if (action === "splice") text.splice(index, size, ...insert)
      }
      assert.equal(plain(after), text.join(""), v.id)
    })
    assert.ok(fresh.length <= 16 && fresh.flatMap(tx => tx.ops).length <= 400, v.id)
    assert.ok(fresh.reduce((n, tx) => n + tx.bytes.length, 0) <= 16384, v.id)
    assert.ok(v.base.every(tx => ["aa", "ab", "ac"].includes(tx.actor)), v.id)
    // Only one vector has canonically equal names, both from a single group.
    const names = new Set(fresh.flatMap(tx => tx.ops).filter(op => op.name !== undefined).map(op => op.name))
    assert.equal(names.size - new Set([...names].map(name => name.normalize("NFC"))).size, v.id === "equivalent-names" ? 1 : 0, v.id)
  }
  assert.deepEqual(find("equivalent-names").left[0].map(edit => edit[4]), [e, d])
  for (const group of groupsOf(find("sixteen"))) assert.equal(group.length, 16)
})

test("both authors mix marks, removals and typing in one change at every stage", () => {
  for (const label of ["left", "right", "next", "late", "last", "fresh"]) {
    const groups = vectors.slice(0, -1).flatMap(v => label === "left" || label === "right" ? v[label] : [v[label]])
    const mixed = group => new Set(group.map(edit => edit[0] === "splice")).size === 2
    assert.ok(groups.filter(mixed).length >= 10, label)
    assert.deepEqual([...new Set(groups.flat().map(edit => edit[0]))].sort(), ["mark", "splice", "unmark"], label)
  }
  for (const action of ["mark", "unmark"]) {
    const used = vectors.slice(0, -1).flatMap(groupsOf).flat().filter(edit => edit[0] === action && edit[2] < edit[3]).map(edit => edit.at(-1))
    assert.deepEqual([...new Set(used)].sort(), ["after", "before", "both", "none"], action)
  }
})

test("a base with more than 16 edits in one change, which arrives compressed", () => {
  const v = find("long-input"), [, long] = v.base
  const marks = long.ops.filter(op => op.action === "markBegin").length, deleted = long.ops.filter(op => op.action === "del").length
  // The deletions run from right to left, so each needs a splice of its own.
  assert.deepEqual([marks, deleted, long.ops.filter(op => op.action === "insert").length], [11, 8, 1])
  assert.deepEqual(long.ops.filter(op => op.action === "del").map(op => parseInt(op.elem)), [11, 10, 9, 8, 7, 6, 5, 4])
  const wrapped = frameMarkedInputs(vectors).flatMap(({ id, base, input }) => base.flatMap((tx, i) => input[i] === tx.bytes ? [] : [`${id}:${i}`]))
  assert.deepEqual(wrapped, ["long-input:1", "hidden-budget:0"])
})

test("live groups of exactly 256 and 257 canonical bytes, and of more than 512", () => {
  const size = id => byModel(find(id)).left.at(-1).bytes.length / 2
  assert.deepEqual([size("size-256"), size("size-257")], [256, 257])
  assert.ok(size("hidden-budget") > 512)
})

test("groups without effect leave two heads alone, and unseen ones are changes", () => {
  const added = id => {
    const list = []
    byModel(find(id), ({ before, after }) => {
      assert.ok(after.length > before.length || after === before)
      list.push(after.length - before.length)
    })
    return list
  }
  // In order of left, right, next, late, last and fresh.
  assert.deepEqual(added("all-empty"), [0, 1, 0, 0, 1, 0, 1])
  assert.deepEqual(added("unseen"), [1, 1, 1, 1, 1, 1])
  const v = find("all-empty"), { base, met, last, fresh } = byModel(v), heads = history => markCut(history).observation.heads.length
  assert.deepEqual([base, met, last, fresh].map(heads), [2, 2, 2, 1])
  // Nor do such edits change a group with others in it.
  const [, group] = v.left
  assert.equal(markGroupEdit(base, "bb", group).at(-1).hash, markGroupEdit(base, "bb", [group[1]]).at(-1).hash)
  const empty = find("empty-marks"), [[both, , typed]] = empty.left
  assert.equal(byModel(empty).left.at(-1).hash, markGroupEdit(empty.base, "bb", [both, typed]).at(-1).hash)
})

test("aliases are single edits, and other vectors have a group that is not", () => {
  const key = ["t"]
  const single = { left: ["splice", key, 1, 1, "A"], right: ["splice", key, 3, 0, "CD"], next: ["splice", key, 3, 2, ""],
    late: ["mark", key, 0, 1, "i", { bool: true }, "none"], last: ["splice", key, 4, 0, "km"], fresh: ["unmark", key, 0, 1, "i", "none"] }
  const v = find("aliases"), labels = new Map(Object.keys(single).map(label => [label === "left" || label === "right" ? v[label][0] : v[label], label]))
  byModel(v, ({ group, actor, before, after }) =>
    assert.equal(after.at(-1).hash, markEdit(before, actor, single[labels.get(group)]).at(-1).hash, labels.get(group)))
  // One edit alone writes one pair of ends, or insertions in a run and then
  // deletions, never both.
  const alone = ({ ops }) => ops[0].action === "markBegin" ? ops.length === 2
    : ops.every((op, i) => op.action === "del" || op.action === "insert" && (!i || op.elem === ops[i - 1].id))
  for (const other of vectors) {
    const found = []
    byModel(other, ({ before, after }) => { if (after !== before) found.push(alone(after.at(-1))) })
    // Each group of all-empty has at most one edit with an effect.
    assert.equal(found.every(Boolean), ["aliases", "all-empty"].includes(other.id), other.id)
  }
})

test("only the finished text is charged", () => {
  const v = find("hidden-budget"), [[first, second, erase]] = v.left, limit = 131072
  const charge = history => JSON.parse(JSON.stringify(Object.values(markCut(history).observation.spans)[0]))
    .reduce((n, { text, marks = {} }) => n + scalars(text).length * Object.entries(marks)
      .reduce((m, [name, { str = "" }]) => m + 32 + Buffer.byteLength(name) + Buffer.byteLength(str), 0), 0)
  const once = markGroupEdit(v.base, "bb", [first])
  assert.equal(charge(once) * 2, 131400)
  assert.throws(() => markGroupEdit(once, "bb", [second]), new RegExp(String(limit)))
  assert.throws(() => markGroupEdit(v.base, "bb", [first, second]), new RegExp(String(limit)))
  const { left, right, ...rest } = byModel(v)
  assert.equal(charge(left), 130816)
  for (const history of [left, right, ...Object.values(rest)]) assert.ok(charge(history) <= limit)
  // A reader that has right charges less, but still too much in the middle.
  assert.equal(131400 - 292, 131108)
  assert.equal(charge(rest.joined), 130816 - 292)
  assert.ok(131108 > limit)
})

test("vectors that look alike and then differ after the same edits", () => {
  for (const [a, b, same, different] of [
    ["delete-link", "link-delete", "left", "joined"],
    ["erased-mark", "erased-mark-both", "joined", "next"],
  ]) {
    const [x, y] = [find(a), find(b)].map(v => byTree(v))
    assert.equal(show(x[same]), show(y[same]), a)
    assert.notEqual(show(x[different]), show(y[different]), a)
  }
})

test("vectors are reproducible over the 31-bit domain and only one depends on the seed", () => {
  assert.deepEqual(markGroupVectors(42), vectors)
  assert.deepEqual(markGroupVectors(0).slice(0, -1), vectors.slice(0, -1))
  assert.equal(markGroupVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  assert.equal(new Set(seeded.map(v => JSON.stringify(v))).size, seeded.length)
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => markGroupVectors(seed), RangeError)
})

const splices = edit => edit[0] === "splice"
// A mark under a later one of the same name and range, or a removal of it.
const superseded = group => group.filter((edit, i) => splices(edit) ||
  !group.slice(i + 1).some(other => !splices(other) && [2, 3, 4].every(n => other[n] === edit[n])))
const touching = group => group.flatMap((edit, i) => {
  const joins = (a, b) => a?.[0] === "mark" && b?.[0] === "mark" && a[3] === b[2] && JSON.stringify(a.slice(4)) === JSON.stringify(b.slice(4))
  return joins(group[i - 1], edit) ? [] : joins(edit, group[i + 1]) ? [edit.with(3, group[i + 1][3])] : [edit]
})
// Leave out what the group itself erased. What hung from it moves up, and the
// boundaries stay, or go too if they hung from it.
function tidy(ops, boundaries) {
  const gone = new Set(ops.filter(op => op.action === "del" && ops.some(({ id }) => id === op.elem)).map(op => op.elem))
  if (boundaries) for (const [i, op] of ops.entries()) if (op.action === "markEnd" && gone.has(op.elem)) [ops[i - 1].id, op.id].forEach(id => gone.add(id))
  const up = id => gone.has(id) ? up(ops.find(op => op.id === id).elem) : id
  const kept = ops.filter(op => !gone.has(op.id) && !(op.action === "del" && gone.has(op.elem))).map(op => ({ ...op, elem: up(op.elem) }))
  const [first, actor] = [parseInt(ops[0]?.id), ops[0]?.id.split("@")[1]], ids = new Map(kept.map((op, i) => [op.id, `${first + i}@${actor}`]))
  return kept.map(op => ({ ...op, id: ids.get(op.id), elem: ids.get(op.elem) ?? op.elem }))
}
const own = (op, pending) => pending.ops.some(({ id }) => id === op.id)

// Each wrong writer, with vectors whose formatting alone exposes it, and those
// where every display is right and only the recorded operations differ.
const faults = [
  ["every edit resolved against the old text", { view: history => history }, ["mark-type", "type-mark", "two-ends", "live-positions", "empty-text"], ["unseen"]],
  ["own new boundaries ignored", { boundaries: (gap, pending) => rules.boundaries(gap).filter(op => !own(op, pending)) }, ["mark-type", "two-ends", "two-starts", "same-name", "emptied"], ["repeated", "hidden-budget"]],
  ["splices before marks", { edits: group => [...group.filter(splices), ...group.filter(edit => !splices(edit))] }, ["mark-type", "link-delete", "empty-marks"], ["replace-marked", "values"]],
  ["marks before splices", { edits: group => [...group.filter(edit => !splices(edit)), ...group.filter(splices)] }, ["type-mark", "delete-link", "sixteen"], ["unseen", "unmark-flags"]],
  ["only the last mark of one name and range", { edits: superseded }, ["mark-unmark", "unmark-mark", "same-name", "repeated"], ["unseen", "sixteen"]],
  ["equal marks side by side joined", { edits: touching }, ["adjacent"], []],
  ["text erased in its own group left out", { finish: ops => tidy(ops) }, ["erased-mark", "erased-mark-both"], ["repeated", "size-256", "size-257"]],
  ["erased text left out with its mark", { finish: ops => tidy(ops, true) }, ["erased-mark", "erased-mark-both"], ["repeated"]],
  ["stops inside an emptied mark", { boundaries: gap => rules.boundaries(gap).map(op => ({ ...op, begin: undefined })) }, ["delete-marked", "empty-marks", "empty-text", "emptied"], ["unseen"]],
  ["the end of an emptied mark that began inside another", { crossed: () => false }, [], ["erased-slots"]],
  ["every boundary stops", { stops: () => true }, ["mark-unmark", "clear-first", "adjacent"], ["values", "hidden-budget"]],
  ["a mark on no text that nothing can join", { writes: () => true }, ["all-empty", "sixteen"], ["empty-marks", "aliases"]],
  ["marks on no text left out", { writes: (from, to) => from < to }, ["empty-marks", "empty-text"], ["unseen", "erased-slots"]],
  ["the next counter after the first operation of the last change", { counter: history => Math.max(...counters(history).map((ids, i) => i ? ids[0] : ids.at(-1))) }, ["delete-link", "mark-unmark", "erased-mark"], ["all-empty"]],
  ["a change for each edit", { parts: group => group.map(edit => [edit]) }, [], ["mark-type", "same-name", "erased-mark", "hidden-budget", "size-256", "seeded-42"]],
  ["a change for a group without effect", { keepEmpty: true }, [], ["all-empty"]],
]
for (const [name, rule, seen, hidden] of faults) test(`vectors expose: ${name}`, () => {
  for (const id of seen) assert.notDeepEqual(displays(find(id), rule), displays(find(id)), id)
  for (const id of hidden) {
    assert.deepEqual(displays(find(id), rule), displays(find(id)), id)
    assert.notDeepEqual(Object.values(byTree(find(id), rule)).map(records), Object.values(byTree(find(id))).map(records), id)
  }
})
