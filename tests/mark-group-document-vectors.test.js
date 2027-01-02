import assert from "node:assert/strict"
import test from "node:test"
import { deflateRawSync } from "node:zlib"
import { chunk, DEFLATE, documentBody } from "../runner/format.js"
import { verifyMarkDocument } from "../runner/mark-document-witness.js"
import { extraMarkGroupDocumentVectors } from "../runner/mark-group-document-vectors.js"
import { markGroupVectors } from "../runner/mark-group-vectors.js"
import { markCut, markGroupEdit } from "../runner/mark-model.js"
import { frameMarkedInputs } from "../runner/mark-splices.js"
import { validate } from "../runner/schema.js"

const vectors = extraMarkGroupDocumentVectors(42), shared = markGroupVectors(42)
const find = id => vectors.find(v => v.id === id) ?? assert.fail(id)
const seeded = seed => markGroupVectors(seed).at(-1)
const split = id => [parseInt(id), id.split("@")[1]]
const order = (a, b) => split(a.id)[0] - split(b.id)[0] || (split(a.id)[1] < split(b.id)[1] ? -1 : 1)

// A reading and an author that share no code with the model. A change is its
// actor, its greatest counter and its operations: a letter or an end of a mark
// with what it follows, or the target of a deletion. List a slot, then those that
// follow it from the greatest ID down. What follows an unknown slot is never
// reached, and nor is the end of a mark whose begin is unknown.
function list(history, sort = order) {
  const ops = history.flatMap(tx => tx.ops), gone = new Set(ops.map(op => op.target)), listed = [], stack = [{ id: "_head" }]
  const children = Map.groupBy(ops.filter(op => !op.target), op => op.anchor)
  while (stack.length) {
    const node = stack.pop()
    if (node.anchor) listed.push({ ...node, erased: gone.has(node.id) })
    stack.push(...(children.get(node.id) ?? []).toSorted(sort))
  }
  return listed
}
const shown = slots => slots.filter(slot => slot.char !== undefined && !slot.erased)
const text = history => shown(list(history)).map(slot => slot.char).join("")

// Each visible letter with the marks open there and the winner for each name.
function cells(history, { sort = order, nearest = false } = {}) {
  const open = [], found = []
  for (const slot of list(history, sort)) {
    if (slot.name) open.push(slot)
    else if (slot.begin) {
      const at = nearest ? open.length - 1 : open.findIndex(({ id }) => id === slot.begin)
      if (at >= 0) open.splice(at, 1)
    } else if (!slot.erased) {
      found.push({ char: slot.char, open: [...open], winners: [...Map.groupBy(open, ({ name }) => name).values()].map(same => same.toSorted(sort).at(-1)) })
    }
  }
  return found
}
// One line: plain text, and [text|name,name=value] for what is marked. True is
// left out.
function show(history, reading) {
  const runs = []
  for (const { char, winners } of cells(history, reading)) {
    const marks = winners.filter(({ value }) => value !== null).sort((a, b) => a.name < b.name ? -1 : 1)
      .map(({ name, value }) => value === true ? name : `${name}=${value}`).join()
    if (runs.at(-1)?.[1] === marks) runs.at(-1)[0] += char
    else runs.push([char, marks])
  }
  return runs.map(([text, marks]) => marks ? `[${text}|${marks}]` : text).join("")
}

// New slots follow the last stop in their gap: a begin that expands or an end that
// does not. Pass over a mark that expands at the beginning if both its ends are in
// the gap, and all between them, unless it begins inside another one passed over.
// Without a stop, follow the letter before the gap.
function gap(slots, index) {
  const letters = shown(slots), at = slot => slots.indexOf(slot), previous = letters[index - 1]
  const ends = slots.slice(previous ? at(previous) + 1 : 0, letters[index] ? at(letters[index]) : slots.length).filter(slot => slot.char === undefined)
  const passed = []
  for (const end of ends) {
    const begin = ends.find(({ id }) => id === end.begin)
    if (begin?.expand && !passed.some(([from, to]) => at(from) < at(begin) && at(begin) < at(to))) passed.push([begin, end])
  }
  const stops = ends.filter(slot => slot.expand === !!slot.name && !passed.some(([from, to]) => at(from) <= at(slot) && at(slot) <= at(to)))
  return (stops.at(-1) ?? previous)?.id ?? "_head"
}
function write(history, actor, group) {
  const first = Math.max(...history.map(tx => tx.max)) + 1, ops = [], after = [...history, { actor, ops }]
  const add = op => {
    ops.push({ id: `${first + ops.length}@${actor}`, ...op })
    return ops.at(-1).id
  }
  for (const [action, , from, size, ...rest] of group) {
    const slots = list(after)
    if (action === "splice") {
      let anchor = gap(slots, from)
      for (const char of rest[0]) anchor = add({ anchor, char })
      for (const { id } of shown(slots).slice(from, from + size)) add({ target: id })
      continue
    }
    const expand = ["before", "after"].map(edge => [edge, "both"].includes(rest.at(-1)))
    if (from === size && !expand.includes(true)) continue
    const end = gap(slots, size), value = action === "mark" ? Object.values(rest[1])[0] : null
    const begin = add({ anchor: gap(slots, from), name: rest[0], value, expand: expand[0] })
    add({ anchor: from === size ? begin : end, begin, expand: expand[1] })
  }
  if (!ops.length) return history
  after.at(-1).max = first + ops.length - 1
  return after
}

// Read the model's operations as such a history, without the text itself.
const plain = history => history.map(({ actor, start, ops }) => ({ actor, max: start + ops.length - 1,
  ops: ops.flatMap(({ id, action, elem, name, value, expand }, i) => action === "makeText" ? [] : [{ id, ...{
    insert: () => ({ anchor: elem, char: value.str }), del: () => ({ target: elem }), markEnd: () => ({ anchor: elem, begin: ops[i - 1].id, expand }),
    markBegin: () => ({ anchor: elem, name, value: Object.values(value)[0], expand }),
  }[action]() }]) }))

// The schedule of text-documents.js. Each process knows a file, as reopen gives
// it back, and what is delivered to it later. left, late and merged are never saved.
const files = ["base", "right", "joined", "next", "last", "fresh"]
function play(v, start, edit, reopen = history => history) {
  const a = v.leftActor ?? "bb", b = v.rightActor ?? "bc"
  const by = (history, actor, groups) => groups.reduce((past, group) => edit(past, actor, group), history)
  const base = reopen(start), left = by(base, a, v.left), right = by(base, b, v.right)
  const joined = [...reopen(right), ...left.slice(base.length)], next = edit(reopen(joined), a, v.next)
  const late = edit(reopen(right), b, v.late), merged = [...reopen(next), ...late.slice(right.length)]
  const last = edit(merged, b, v.last), fresh = edit(reopen(last), a, v.fresh)
  return { base, left, right, joined, next, late, merged, last, fresh, returned: reopen(fresh) }
}
const model = v => play(v, v.base, markGroupEdit)
const tree = (v, reopen) => play(v, plain(v.base), write, reopen)
const displays = (v, { reopen, ...reading } = {}) => Object.values(tree(v, reopen)).map(history => show(history, reading))

// Pinned from the model, and checked against the reading above: base, left
// and right alone, joined, next, late on the right branch, next and late merged,
// last and fresh.
const expected = {
  "begin-at-erased": ["ab", "a[b|b]", "ab.", "a[b|b].", "a[b|b]N.", "aLb!", "aL[b|b]N!", "akLbN!", "kFLbN!"],
  "begin-at-visible": ["ab", "a[b|b]", "ab.", "a[b|b].", "a[b|b]N.", "aLb!", "a[Lb|b]N!", "ak[L|b]bN!", "kF[L|b]bN!"],
  "pair-around-erased": ["abc", "ac", "abc.", "ac.", "aNcM.", "abLc!", "aN[L|m]cM!", "[a|i]N[Lk|m]cM!", "N[FLk|m]cM!"],
  "pair-beside-erased": ["abc", "ac", "abc.", "ac.", "aNcM.", "abLc!", "aNLcM!", "[a|i]NLkcM!", "NFLkcM!"],
  "crossed-authors": [
    "abcd", "", "a[bcd|c=g]", "", "[N|c=n]", "aA[bBcCDd|c=g]", "[A|c=r][BCD|c=g][N|c=n]", "[A|c=r]BC[D|c=g][kN|c=n]", "[A|c=r]C[FD|c=g][kN|c=n]",
  ],
  "marks-between-deletes": ["abcdefgh", "b[c|b]efh", "bc[d|l=u]gh", "b[c|b]h", "[c|b]", "c[d|l=u]g", "[c|b]", "", "[FG|l=u]"],
  "cancelled-erased": ["ab", "ab", "ab", "ab", "[N|b]b", "aL", "L[N|b]", "[L|i][k|b,i][N|b]", "[k|b,i][NF|b]"],
  "unseen-styles": [...Array(8).fill("ab"), "[F|b,i]b"],
  "flag-edge": ["ab", "[L|m]ab", "b", "[L|m]b", "[N|m]Lb", "[b|n]l", "[N|m,n][Lb|n]l", "[kN|m,n][b|n]l", "[N|m,n][bF|n]l"],
  // The letters of right stand first in each gap. Up to i they are inside the
  // removal around the letter of left.
  "full-operations": [
    "[xxxxxxxxxxxxxxxx|m]", "[x|m]A[x|m]B[x|m]C[x|m]D[x|m]E[x|m]F[x|m]G[x|m]H[xxxxxxxx|m]", "[xpxoxnxmxlxkxjxixhxgxfxexdxcxbx|m]a",
    "[xp|m]A[xo|m]B[xn|m]C[x|m]mD[x|m]lE[x|m]kF[x|m]jG[x|m]iH[xhxgxfxexdxcxbx|m]a", "kF[x|m]jG[x|m]iH[xhxgxfxexdxcxbx|m]a",
    "[xpxoxnxmxlxkxjxixhxgxfxexdxcxbx|m]a", "kF[x|m]jG[x|m]iH[xhxgxfxexdxcxbx|m]a", "kF[x|m]jG[x|m]iH[xhxgxfxexdxcxbxz|m]",
    "Fj[x|m]H[hgfexdxcxbxz|m][HIGFEDCBA|k]",
  ],
  "full-changes": ["", "[q|c=p]", "", "q", "[N|c=0c]", "[L|c=r,l=u]", "[L|l=u][N|c=0c]", "L[kN|c=0c]", "L[FN|c=0c]"],
}

test("predicted formatting at every join and edit", () => {
  assert.deepEqual(vectors.map(v => v.id), Object.keys(expected))
  for (const v of vectors) assert.deepEqual(displays(v), [...expected[v.id], expected[v.id].at(-1)], v.id)
})

test("the model writes the same operations and shows the same formatting", () => {
  for (const v of [...vectors, ...shared]) {
    const other = tree(v)
    for (const [stage, history] of Object.entries(model(v))) {
      const [spans = []] = Object.values(markCut(history).observation.spans)
      assert.deepEqual(plain(history), other[stage], `${v.id}:${stage}`)
      assert.equal(spans.map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks).sort(([a], [b]) => a < b ? -1 : 1)
        .map(([name, value]) => value.bool === true ? name : `${name}=${Object.values(value)[0]}`).join()}]` : text).join(""), show(other[stage]), `${v.id}:${stage}`)
    }
  }
})

test("groups are valid and in bounds, and each writes a change", () => {
  const ids = [...shared, ...vectors].map(v => v.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const v of vectors) {
    assert.deepEqual(Object.keys(v).slice(0, 8), ["id", "base", "left", "right", "next", "late", "last", "fresh"])
    play(v, v.base, (history, actor, group) => {
      validate("request", { op: "edit", doc: "a", do: group })
      assert.ok(group.length >= 1 && group.length <= 16, v.id)
      let size = Array.from(text(plain(history))).length
      for (const [action, path, from, n, insert] of group) {
        assert.deepEqual(path, ["t"])
        assert.ok(action === "splice" ? from + n <= size : from <= n && n <= size, `${v.id}: ${action} ${from}`)
        if (action === "splice") size += Array.from(insert).length - n
      }
      const after = markGroupEdit(history, actor, group)
      assert.equal(after.length, history.length + 1, v.id)
      return after
    })
    const names = new Set(model(v).fresh.flatMap(tx => tx.ops).map(op => op.name ?? ""))
    assert.equal(new Set([...names].map(name => name.normalize("NFC"))).size, names.size, v.id)
  }
})

// What a file says about a slot: itself and its deletions by ID.
function stored(history) {
  const deletions = Map.groupBy(history.flatMap(tx => tx.ops).filter(op => op.target), op => op.target)
  return list(history).map(({ erased, ...slot }) => ({ ...slot, links: (deletions.get(slot.id) ?? []).toSorted(order).map(op => op.id) }))
}
// A save of a history of the model, written here, and the size of each plain column.
function save(history, compress) {
  const actors = [...new Set(history.map(tx => tx.actor))].sort(), position = new Map(history.map((tx, i) => [tx.hash, i])), sizes = {}
  const ref = id => id === "_head" ? [null, 0] : [actors.indexOf(split(id)[1]), split(id)[0]]
  const [{ id: object, key }] = history[0].ops, { heads } = markCut(history).observation
  const rows = stored(plain(history)).map(({ id, anchor, char, name, value, expand, links }) => {
    const content = char ?? value, raw = Buffer.from(typeof content === "string" ? content : "")
    return { id: ref(id), obj: ref(object), elem: ref(anchor), insert: true, action: char === undefined ? 7 : 1, value: raw.toString("hex"), name: name ?? null,
      meta: typeof content === "string" ? raw.length * 16 + 6 : typeof content === "boolean" ? 1 + content : 0, expand: !!expand, links: links.map(ref) }
  })
  const edit = columns => columns.map(([spec, data]) => {
    if (data) sizes[spec] = data.length
    return compress && data?.length >= 256 ? [spec | DEFLATE, deflateRawSync(data)] : [spec, data]
  })
  const hex = chunk(0, documentBody(history.map(tx => ({ actor: actors.indexOf(tx.actor), seq: tx.seq, maxOp: tx.start + tx.ops.length - 1, deps: tx.deps.map(hash => position.get(hash)) })),
    [{ id: ref(object), key, action: 4, meta: 0 }, ...rows], { actors, heads, index: heads.map(hash => position.get(hash)), edit, editChanges: edit })).toString("hex")
  return { hex, sizes, bytes: hex.length / 2 }
}

test("every file and live change fits in 4 KiB without compression, for any seed tried", () => {
  const largest = { file: 0, change: 0 }
  for (const v of [...vectors, ...shared, ...[0, 1, 7, 99, 1000, 65536, 0x7fffffff].map(seeded)]) {
    const all = model(v)
    for (const key of files) for (const compress of [false, true]) {
      const { hex, bytes } = save(all[key], compress)
      verifyMarkDocument(hex, all[key])
      largest.file = Math.max(largest.file, bytes)
    }
    largest.change = Math.max(largest.change, ...all.fresh.slice(v.base.length).map(tx => tx.bytes.length / 2))
  }
  assert.ok(largest.file <= 4096 && largest.change <= 4096, JSON.stringify(largest))
})

test("histories reach but never exceed the limits of changes, actors and operations", () => {
  const sizes = Object.fromEntries(vectors.map(v => {
    const { fresh } = model(v), ops = fresh.flatMap(tx => tx.ops), count = (...actions) => ops.filter(op => actions.includes(op.action)).length
    return [v.id, [fresh.length, new Set(fresh.map(tx => tx.actor)).size, ops.length, count("markBegin", "markEnd"), count("del")]]
  }))
  assert.deepEqual(sizes["full-operations"], [8, 3, 512, 374, 56])
  assert.deepEqual(sizes["full-changes"], [64, 16, 190, 66, 72])
  for (const [changes, actors, ops] of Object.values(sizes)) assert.ok(changes <= 64 && actors <= 16 && ops <= 512)
  const { base, left, right, next, late, last, fresh } = find("full-operations")
  assert.ok([...left, ...right, next, late, last, fresh].every(group => group.length === 16))
  assert.equal(markCut(find("full-changes").base).observation.heads.length, 13)
  // These two arrive compressed, each in one long change of the base.
  const wrapped = frameMarkedInputs(vectors).flatMap(({ id, base, input }) => base.flatMap((tx, i) => input[i] === tx.bytes ? [] : [`${id}:${i}`]))
  assert.deepEqual(wrapped, ["flag-edge:1", "full-operations:1"])
  const { ops } = base[1]
  assert.deepEqual([ops.findIndex(op => op.action !== "del"), ops.length - 1 - ops.findLastIndex(op => op.action !== "del")], [16, 8])
})

test("one more mark takes the expand flags from 255 to 256 bytes", () => {
  const all = model(find("flag-edge")), sizes = files.map(key => save(all[key]).sizes)
  assert.deepEqual(sizes.map(size => size[148]), [255, 256, 258, 258, 260, 260])
  assert.ok(sizes.every(size => size[165] > 256))
  for (const v of vectors) for (const key of files) if (v.id !== "flag-edge") {
    assert.ok(Object.values(save(model(v)[key]).sizes).every(n => n < 256), `${v.id}:${key}`)
  }
})

test("twins look the same until a letter arrives late, and their files differ in one anchor", () => {
  for (const [a, b] of [["begin-at-erased", "begin-at-visible"], ["pair-around-erased", "pair-beside-erased"]]) {
    const [x, y] = [a, b].map(id => displays(find(id)))
    assert.deepEqual(x.slice(0, 6), y.slice(0, 6))
    for (const i of [6, 7, 8]) assert.notEqual(x[i], y[i])
  }
  // Names of slots instead of IDs, since the order of the edits decides those.
  const anchors = id => {
    const { joined } = tree(find(id)), names = new Map([["_head", "head"], ...list(joined).map(op => [op.id, op.char ?? (op.name ? `<${op.name}` : ">")])])
    return Object.fromEntries(list(joined).map(op => [names.get(op.id), names.get(op.anchor)]))
  }
  assert.deepEqual(anchors("begin-at-erased"), { a: "head", X: "a", Y: "X", "<b": "Y", b: "a", ">": "b", ".": "b" })
  assert.deepEqual(anchors("begin-at-visible"), { ...anchors("begin-at-erased"), "<b": "a" })
  assert.deepEqual(anchors("pair-around-erased"), { a: "head", "<m": "a", b: "a", ">": "b", c: "b", ".": "c" })
  assert.deepEqual(anchors("pair-beside-erased"), { ...anchors("pair-around-erased"), ">": "<m" })
})

// A file gives the last counter of each change but not the first. Readers find it
// from the rows and deletions between that and the actor's change before.
function starts(history, rule) {
  const rows = stored(history), ids = rows.map(({ id }) => id), deletions = rows.flatMap(({ links }) => links), seen = new Map()
  return history.map(({ actor, max }, i) => {
    const before = seen.get(actor) ?? 0
    seen.set(actor, max)
    if (!i) return 1 // the text itself has the first operation
    return Math.min(...rule(ids, deletions).map(split).filter(([n, by]) => by === actor && n > before && n <= max).map(([n]) => n))
  })
}
test("the start of every change follows from its rows and deletions together", () => {
  for (const v of [...vectors, ...shared]) {
    const all = model(v)
    for (const key of files) assert.deepEqual(starts(plain(all[key]), (ids, deletions) => [...ids, ...deletions]), all[key].map(tx => tx.start), `${v.id}:${key}`)
  }
  // Rows alone are late for left and last, which start with deletions, and miss
  // next and late, which have nothing else.
  const { fresh } = model(find("marks-between-deletes")), byRows = starts(plain(fresh), ids => ids)
  const off = fresh.flatMap((tx, i) => byRows[i] === tx.start ? [] : [[tx.ops.map(op => op.action).join(" "), byRows[i] - tx.start]])
  assert.deepEqual(off, [
    ["del del markBegin markEnd del", 2], ["del del", Infinity], ["del del", Infinity], ["del markBegin markEnd", 1],
  ])
  assert.equal(shown(list(tree(find("marks-between-deletes")).last)).length, 0)
})

// Wrong peers, each right until it reopens a file. Every later reading and edit
// follows from what they lost. What followed a lost slot moves up.
const change = f => history => {
  const edit = f(history)
  return history.map(tx => ({ ...tx, ops: tx.ops.map(op => op.target ? op : { ...op, ...edit(op) }) }))
}
function without(history, lost) {
  const anchors = new Map(history.flatMap(tx => tx.ops).filter(op => lost.has(op.id)).map(op => [op.id, op.anchor]))
  const up = id => anchors.has(id) ? up(anchors.get(id)) : id
  return history.map(tx => ({ ...tx, ops: tx.ops.filter(op => !lost.has(op.id) && !lost.has(op.target))
    .map(op => op.anchor ? { ...op, anchor: up(op.anchor) } : op) }))
}
const erased = history => new Set(list(history).filter(slot => slot.erased).map(slot => slot.id))
const unseen = history => new Set(history.flatMap(({ ops }) => ops.filter(op => ops.some(({ target }) => target === op.id)).map(op => op.id)))
const lose = choose => history => {
  const keep = choose(cells(history)), slots = list(history), lost = new Set(slots.filter(slot => slot.name && !keep(slot)).map(slot => slot.id))
  return without(history, new Set([...lost, ...slots.filter(slot => lost.has(slot.begin)).map(slot => slot.id)]))
}
const among = (shown, which) => slot => shown.some(cell => cell[which].some(({ id }) => id === slot.id))
// Only the begins of marks leave an erased letter.
const lifted = change(history => {
  const slots = new Map(list(history).map(slot => [slot.id, slot])), up = id => slots.get(id)?.erased ? up(slots.get(id).anchor) : id
  return ({ name, anchor }) => name ? { anchor: up(anchor) } : {}
})
const closed = change(history => {
  const filled = among(cells(history), "open")
  return ({ begin }) => begin && !filled({ id: begin }) ? { anchor: begin } : {}
})
const faults = [
  ["erased letters are left out", h => without(h, erased(h)), ["begin-at-erased", "pair-around-erased", "crossed-authors", "marks-between-deletes", "full-changes"]],
  ["letters erased by the change that typed them are left out", h => without(h, unseen(h)), ["begin-at-erased", "cancelled-erased"]],
  ["a mark begins at the nearest visible letter", lifted, ["begin-at-erased"]],
  ["a mark around nothing visible closes up", closed, ["pair-around-erased", "crossed-authors", "cancelled-erased"]],
  ["marks around nothing visible are left out", lose(shown => among(shown, "open")), ["pair-around-erased", "crossed-authors", "marks-between-deletes", "cancelled-erased", "full-changes"]],
  ["marks that others hide are left out", lose(shown => among(shown, "winners")), ["cancelled-erased", "unseen-styles", "full-operations", "full-changes"]],
  ["removals are left out", lose(() => slot => slot.value !== null), ["cancelled-erased", "crossed-authors", "full-operations", "full-changes"]],
  ["expand flags are lost", change(() => op => op.expand ? { expand: false } : {}), ["cancelled-erased", "unseen-styles", "flag-edge", "full-changes"]],
]
for (const [name, reopen, ids] of faults) test(`formatting exposes: ${name}`, () => {
  for (const id of ids) assert.notDeepEqual(displays(find(id), { reopen }), displays(find(id)), id)
})

test("formatting exposes wrong pairs of ends and a wrong order of actors", () => {
  const lesser = (a, b) => split(a.id)[0] - split(b.id)[0] || (split(a.id)[1] < split(b.id)[1] ? 1 : -1)
  for (const reading of [{ nearest: true }, { sort: lesser }]) {
    assert.notDeepEqual(displays(find("crossed-authors"), reading), displays(find("crossed-authors")))
  }
})

test("the first twin of each pair turns into the second if its anchor moves", () => {
  // Up to fresh, which erases the a that the second mark begins at.
  const before = (id, reopen) => displays(find(id), { reopen }).slice(0, -1)
  assert.deepEqual(before("begin-at-erased", lifted), before("begin-at-visible"))
  assert.deepEqual(before("pair-around-erased", closed), before("pair-beside-erased"))
})

test("what a file loses first shows when the late letter arrives, or the last one", () => {
  const first = (id, reopen) => {
    const right = displays(find(id)), wrong = displays(find(id), { reopen })
    return ["base", "left", "right", "joined", "next", "late", "merged", "last", "fresh"][right.findIndex((view, i) => view !== wrong[i])]
  }
  const empty = lose(shown => among(shown, "open")), covered = lose(shown => among(shown, "winners"))
  assert.deepEqual([first("begin-at-erased", lifted), first("pair-around-erased", empty), first("crossed-authors", empty)], ["merged", "merged", "merged"])
  assert.deepEqual([first("unseen-styles", covered), first("marks-between-deletes", empty)], ["fresh", "fresh"])
})

test("vectors are reproducible and none depends on the seed", () => {
  for (const seed of [0, 42, 0x7fffffff]) assert.deepEqual(extraMarkGroupDocumentVectors(seed), vectors)
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => extraMarkGroupDocumentVectors(seed), RangeError)
})
