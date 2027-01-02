import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { markCut, markEdit, markGroupEdit } from "../runner/mark-model.js"
import { groupEdit } from "../runner/text-group-model.js"

const yes = { bool: true }, str = s => ({ str: s })
const splice = (index, count, insert) => ["splice", ["t"], index, count, insert]
const mark = (start, end, expand = "none", name = "b", value = yes) => ["mark", ["t"], start, end, name, value, expand]
const unmark = (start, end, expand = "none", name = "b") => ["unmark", ["t"], start, end, name, expand]
const start = (text, ...edits) => edits.reduce((past, edit) => markEdit(past, "aa", edit), markEdit([], "aa", ["put", ["t"], { text }]))
const singly = (history, actor, group) => group.reduce((past, edit) => markEdit(past, actor, edit), history)
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
const observe = history => markCut(history).observation
const opsSince = (base, history) => history.slice(base.length).flatMap(tx => tx.ops)

// Spans as one line: plain text, and [text|name,name=value] for what is marked.
const show = history => (observe(history).spans["/t"] ?? []).map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks)
  .map(([name, v]) => name + (v.bool === true ? "" : "=" + Object.values(v)[0])).join()}]` : text).join("")
// "+x<2@aa" inserts x after 2@aa and "-2@aa" deletes it. "b<" begins b, "b0<" its
// removal and "/<" ends either. A "+" before "<" is an edge that expands.
const row = op => op.action === "del" ? `-${op.elem}` : ({
  insert: () => `+${op.value.str}`,
  markBegin: () => op.name + ("null" in op.value ? "0" : "") + (op.expand ? "+" : ""),
  markEnd: () => "/" + (op.expand ? "+" : ""),
})[op.action]() + `<${op.elem}`
const rows = tx => [tx.start, ...tx.ops.map(row)].join(" ")

// In ab, a is 2@aa and b is 3@aa, so bb starts at 4. In abc, bb starts at 5. Each
// line gives the rows, what they show and what it shows once dd types ! at
// an index after seeing everything. The public APIs of Rust 0.13.0
// (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381), which share a core, wrote the same
// bytes for both changes of each line and showed the same spans.
const cases = [
  // Boundaries of this change steer the next edit in it.
  ["mark, type before", "ab", [mark(1, 2, "before"), splice(1, 0, "X")], "4 b+<2@aa /<3@aa +X<4@bb", "a[Xb|b]", 1, "a[!Xb|b]"],
  ["mark, type after", "ab", [mark(0, 1), splice(1, 0, "X")], "4 b<_head /<2@aa +X<5@bb", "[a|b]Xb", 1, "[a|b]!Xb"],
  ["type, mark it", "ab", [splice(0, 0, "Z"), mark(0, 1)], "4 +Z<_head b<_head /<4@bb", "[Z|b]ab", 1, "[Z|b]!ab"],
  ["type, mark the next", "ab", [splice(1, 0, "X"), mark(2, 3, "before")], "4 +X<2@aa b+<4@bb /<3@aa", "aX[b|b]", 2, "aX[!b|b]"],
  ["type, mark both edges", "ab", [splice(1, 0, "X"), mark(1, 2, "both")], "4 +X<2@aa b+<2@aa /+<4@bb", "a[X|b]b", 2, "a[X!|b]b"],
  // The second end goes outside the first, so later text can have one alone.
  ["link, bold", "ab", [mark(0, 1, "none", "l", str("u")), mark(0, 1, "after")], "4 l<_head /<2@aa b<_head /+<5@bb", "[a|b,l=u]b", 1, "[a|b,l=u][!|b]b"],
  ["bold, link", "ab", [mark(0, 1, "after"), mark(0, 1, "none", "l", str("u"))], "4 b<_head /+<2@aa l<_head /<2@aa", "[a|b,l=u]b", 1, "[a|b,l=u][!|b]b"],
  // Nothing visible remains of the bold, which still decides what comes next.
  ["mark, unmark", "ab", [mark(0, 1, "after"), unmark(0, 1)], "4 b<_head /+<2@aa b0<_head /<2@aa", "ab", 1, "a[!|b]b"],
  ["neighbors", "ab", [mark(0, 1), mark(1, 2)], "4 b<_head /<2@aa b<5@bb /<3@aa", "[ab|b]", 1, "[a|b]![b|b]"],
  // An emptied pair is passed over only if its begin expands.
  ["empty range", "ab", [mark(1, 1, "both"), splice(1, 0, "X")], "4 b+<2@aa /+<4@bb +X<2@aa", "aXb", 2, "aX!b"],
  ["replace at once", "ab", [mark(0, 1, "both"), splice(0, 1, "X")], "4 b+<_head /+<2@aa +X<4@bb -2@aa", "[X|b]b", 1, "[X!|b]b"],
  ["delete, type", "ab", [mark(0, 1, "both"), splice(0, 1, ""), splice(0, 0, "X")], "4 b+<_head /+<2@aa -2@aa +X<_head", "Xb", 1, "X!b"],
  ["emptied", "abc", [mark(0, 2), splice(0, 2, ""), splice(0, 0, "Y")], "5 b<_head /<3@aa -2@aa -3@aa +Y<6@bb", "Yc", 0, "!Yc"],
  ["erased, none", "ab", [splice(1, 0, "X"), mark(1, 2), splice(1, 1, ""), splice(1, 0, "Y")],
    "4 +X<2@aa b<2@aa /<4@bb -4@bb +Y<6@bb", "aYb", 1, "a!Yb"],
  ["erased, both", "ab", [splice(1, 0, "X"), mark(1, 2, "both"), splice(1, 1, ""), splice(1, 0, "Y")],
    "4 +X<2@aa b+<2@aa /+<4@bb -4@bb +Y<2@aa", "aYb", 1, "a!Yb"],
  // Positions follow the text as it is at each edit, in scalars.
  ["shift", "ab", [splice(0, 1, ""), splice(1, 0, "X"), mark(1, 2, "after")], "4 -2@aa +X<3@aa b<3@aa /+<5@bb", "b[X|b]", 2, "b[X!|b]"],
  ["scalars", "ab", [splice(1, 0, "\u{1f4a1}e\u0301"), mark(2, 3, "after"), splice(3, 1, "")],
    "4 +\u{1f4a1}<2@aa +e<4@bb +\u0301<5@bb b<4@bb /+<5@bb -6@bb", "a\u{1f4a1}[e|b]b", 3, "a\u{1f4a1}[e!|b]b"],
]

test("hand-worked rows, formatting and next insertion of grouped edits", () => {
  for (const [id, text, group, expected, shown, at, after] of cases) {
    const base = start(text), history = markGroupEdit(base, "bb", group), tx = history.at(-1)
    assert.equal(history.length, 2, id)
    assert.deepEqual([tx.actor, tx.seq, tx.deps], ["bb", 1, [base[0].hash]], id)
    assert.deepEqual(tx.ops.map(op => op.id), tx.ops.map((_, i) => `${tx.start + i}@bb`), id)
    assert.ok(tx.ops.every(op => op.action === "del" ? op.pred.length === 1 && op.pred[0] === op.elem : !op.pred.length), id)
    assert.equal(rows(tx), expected, id)
    assert.equal(show(history), shown, id)
    const next = markEdit(history, "dd", splice(at, 0, "!"))
    assert.equal(next.at(-1).start, tx.start + tx.ops.length, id)
    assert.equal(show(next), after, id)
  }
})

// Columns written by hand from the rows, in the order begin, end, X, deletion.
// The actor table is bb, aa. Each line of data has its column above it.
test("the bytes and hash of mixed rows, encoded by hand", () => {
  const base = start("ab"), [tx] = markGroupEdit(base, "bb", [mark(0, 1, "both"), splice(0, 1, "X")]).slice(-1)
  const body = Buffer.from([
    "01", "1a190725c9e01787574caaf60bf64d2dcea17d67eac3bb9aa2c9ca1318e3c015", // one dependency
    "01bb", "01", "04", "00", "00", "0101aa", // actor, sequence, start, time, message, others
    "0d", "0102", "0202", "1106", "1306", "3403", "4205", "5605", "5701", "7004", "7102", "7302", "940103", "a50105",
    "0401", "0401", // object 1@aa
    "00017d010001", "7f0002027f7e", // after _head, 2@aa, 4@bb; at 2@aa
    "000301", "02077e0103", // three insertions; actions 7, 7, 1, 3
    "7c02001600", "58", // true, null, one byte of string, null
    "03007f01", "7f01", "7f02", // the deletion alone has a predecessor, 2@aa
    "000202", "7f01620003", // both edges expand; the begin alone has a name
  ].join(""), "hex")
  assert.ok(body.length < 128)
  const hashed = Buffer.concat([Buffer.from([1, body.length]), body]), hash = createHash("sha256").update(hashed).digest()
  assert.equal(tx.hash, hash.toString("hex"))
  assert.equal(tx.bytes, Buffer.concat([Buffer.from("856f4a83", "hex"), hash.subarray(0, 4), hashed]).toString("hex"))
})

test("the edge takes the later color if it expands, else the earlier one if that does", () => {
  for (const [red, blue, at] of ["none", "both"].flatMap(r => ["none", "both"].map(b => [r, b, b === "both" ? "blue" : r === "both" ? "red" : ""]))) {
    const history = markGroupEdit(start("ab"), "bb", [mark(0, 1, red, "c", str("red")), mark(0, 1, blue, "c", str("blue"))])
    assert.equal(show(history), "[a|c=blue]b")
    for (const index of [0, 1]) {
      const { marks } = observe(markEdit(history, "dd", splice(index, 0, "!")))
      assert.equal(marks["/t"].find(m => m.start <= index && index < m.end)?.value.str ?? "", at, `${red},${blue}:${index}`)
    }
  }
})

test("a concurrent insertion or removal shows the order within a group", () => {
  const base = start("abc"), typed = markEdit(base, "cc", splice(2, 0, "X"))
  for (const [group, expected, shown] of [
    [[splice(1, 1, ""), mark(1, 2)], "5 -3@aa b<2@aa /<4@aa", "a[Xc|b]"],
    [[mark(2, 3), splice(1, 1, "")], "5 b<3@aa /<4@aa -3@aa", "aX[c|b]"],
  ]) {
    const history = markGroupEdit(base, "bb", group)
    assert.equal(rows(history.at(-1)), expected)
    assert.equal(show(history), "a[c|b]")
    for (const both of [join(history, typed), join(typed, history)]) assert.equal(show(both), shown)
  }
  // Inherited bold loses to the removal. A mark of its own has a greater ID here.
  const bold = start("ab", mark(0, 1, "after")), cleared = markEdit(bold, "cc", unmark(0, 2))
  for (const [group, expected, shown] of [
    [[splice(1, 0, "X")], "6 +X<2@aa", "aXb"],
    [[splice(1, 0, "X"), mark(1, 2, "both")], "6 +X<2@aa b+<2@aa /+<6@bb", "a[X|b]b"],
  ]) {
    const history = markGroupEdit(bold, "bb", group)
    assert.equal(rows(history.at(-1)), expected)
    assert.equal(show(history), "[aX|b]b")
    for (const both of [join(history, cleared), join(cleared, history)]) assert.equal(show(both), shown)
  }
})

// Without receipts in between, a group and its edits one change at a time write
// the same operations. Each single edit replays the whole history, where a group
// keeps its own slots.
function agrees(base, group, other) {
  const copy = structuredClone(base), whole = markGroupEdit(base, "bb", group), split = singly(base, "bb", group), ops = opsSince(base, split)
  assert.deepEqual(base, copy)
  assert.deepEqual(opsSince(base, whole), ops)
  if (!ops.length) return assert.equal(whole, base)
  assert.equal(whole.length, base.length + 1)
  const { deps, seq, start } = whole.at(-1), before = observe(base)
  assert.deepEqual(deps, before.heads)
  assert.deepEqual([seq, start], [1 + base.filter(tx => tx.actor === "bb").length, 1 + base.reduce((n, tx) => Math.max(n, tx.start + tx.ops.length - 1), 0)])
  assert.equal(show(whole), show(split))
  assert.equal(show(join(whole, other)), show(join(other, split)))
}
const flags = ["before", "after", "both", "none"]
const edits = size => Array.from({ length: size + 1 }, (_, i) => Array.from({ length: size - i + 1 }, (_, n) => [
  splice(i, n, ""), splice(i, n, "x"), unmark(i, i + n, "after"), ...flags.map(flag => mark(i, i + n, flag)),
])).flat(2)

test("all pairs of small edits write the operations of single changes", () => {
  // bb resumes after concurrent marks, and a deleted letter between boundaries.
  const old = start("acb", mark(1, 2, "after"), splice(1, 1, ""))
  const base = join(markEdit(old, "bb", mark(0, 1, "none", "l", str("u"))), markEdit(old, "cc", mark(1, 2, "before")))
  const other = markEdit(base, "cc", splice(1, 0, "z"))
  let count = 0, stale = 0
  for (const a of edits(2)) for (const b of edits(2 + (a[0] === "splice" ? a[4].length - a[3] : 0))) {
    agrees(base, [a, b], other)
    count++
    // The same pair with its second edit placed in the text before the first.
    if (a[0] !== "splice") {
      const [first, second] = [a, b].map(edit => opsSince(base, markEdit(base, "bb", edit)))
      const places = ops => ops.filter(op => op.action !== "del").map(op => op.elem)
      if (second.length && places(second)[0] !== places(opsSince(base, markGroupEdit(base, "bb", [a, b])).slice(first.length))[0]) stale++
    }
  }
  assert.equal(count, 1750) // 30 marks * 42, then 175 after a deletion or nothing and 315 after an insertion
  assert.ok(stale > 100, `${stale}`)
})

test("longer generated groups do too, and only the request limits their length", () => {
  let draw = 0
  const random = n => createHash("sha256").update(`mark-groups:${draw++}`).digest().readUInt32BE() % n
  const pick = list => list[random(list.length)]
  for (const length of [3, 4, 8, 16, 17, 24]) for (let round = 0; round < 8; round++) {
    const base = start("abcd", mark(1, 3, pick(flags))), group = []
    for (let size = 4; group.length < length;) {
      const from = random(size + 1), to = from + random(Math.min(2, size - from) + 1), text = pick(["", "x", "\u{1f4a1}y"])
      const edit = pick([splice(from, to - from, text), mark(from, to, pick(flags), pick(["b", "i"]), pick([yes, str("v")])), unmark(from, to, pick(flags))])
      if (edit[0] === "splice") size += [...text].length - (to - from)
      group.push(edit)
    }
    agrees(base, group, markEdit(base, "cc", splice(2, 0, "z")))
  }
})

test("a group of one is a single edit, and one of splices needs no marks", () => {
  const base = start("ab", mark(0, 1, "after"), splice(0, 1, ""))
  for (const edit of edits(1)) assert.deepEqual(markGroupEdit(base, "bb", [edit]), markEdit(base, "bb", edit))
  const plain = start("abc"), group = [splice(1, 0, "XY"), splice(2, 2, ""), splice(1, 0, "Z")]
  assert.deepEqual(markGroupEdit(plain, "bb", group), groupEdit(plain, "bb", group))
  // A change does not tell how many edits made it.
  for (const same of [[splice(1, 0, "X"), splice(2, 1, "")], [splice(1, 0, ""), splice(1, 1, "X"), mark(1, 1)]]) {
    assert.deepEqual(markGroupEdit(plain, "bb", same), markEdit(plain, "bb", splice(1, 1, "X")))
  }
})

test("a group without effect is no change, but each of its edits is checked", () => {
  const base = start("ab")
  assert.equal(markGroupEdit(base, "bb", [splice(1, 0, ""), mark(1, 1), unmark(2, 2)]), base)
  assert.equal(rows(markGroupEdit(base, "bb", [mark(1, 1), splice(1, 0, "X"), unmark(0, 0)])[1]), "4 +X<2@aa")
  // Text typed and erased, or a mark on no text, is a change all the same.
  for (const [group, next] of [[[splice(1, 0, "X"), splice(1, 1, "")], 6], [[mark(1, 1, "after")], 6]]) {
    const history = markGroupEdit(base, "bb", group)
    assert.deepEqual([history.length, show(history)], [2, "ab"])
    assert.equal(markEdit(history, "bb", splice(0, 0, "!")).at(-1).start, next)
  }
  for (const late of [splice(3, 0, ""), mark(3, 3), unmark(0, 0, "none", "")]) assert.throws(() => markGroupEdit(base, "bb", [splice(0, 0, ""), late]), /^Error: expected/)
})

test("refuse a group as a whole, and leave the history as it was", () => {
  const base = start("ab", mark(0, 1)), copy = structuredClone(base), good = [splice(1, 0, "X"), mark(0, 1, "after")]
  const control = markGroupEdit(base, "bb", good)
  for (const bad of [undefined, null, {}, [], "mark", mark(0, 1), [good]]) assert.throws(() => markGroupEdit(base, "bb", bad), /^Error: expected/, JSON.stringify(bad))
  for (const last of [
    null, [], ["put", ["t"], { text: "" }], ["put", ["m"], { text: "" }], ["insert", ["t", 0], str("x")], ["splitBlock", ["t"], 0, {}],
    splice(4, 0, "x"), splice(2, 2, ""), splice(0, 0, "\ud83d"), splice(0.5, 0, ""), ["splice", ["m"], 0, 0, "x"],
    mark(0, 4), mark(4, 4), mark(1, 0), mark(0, 1, "start"), mark(0, 1, "none", ""), mark(0, 1, "none", "b", { int: "1" }), unmark(0, 9), [...unmark(0, 1), 1],
  ]) assert.throws(() => markGroupEdit(base, "bb", [...good, last]), /^Error: expected/, JSON.stringify(last))
  assert.throws(() => markGroupEdit([], "aa", [["put", ["t"], { text: "" }]]), /expected a splice, mark or unmark/)
  for (const edit of [splice(0, 0, "x"), mark(0, 0)]) assert.throws(() => markGroupEdit([], "aa", [edit]), /^Error: expected/)
  assert.deepEqual(base, copy)
  assert.deepEqual(markGroupEdit(base, "bb", good), control)
  for (const value of [control, control.at(-1), control.at(-1).ops, ...control.at(-1).ops]) assert.ok(Object.isFrozen(value))
})

test("every operation counts toward the limit, even on erased text", () => {
  const full = start("x".repeat(506)), group = [splice(0, 0, "y"), mark(0, 1), splice(0, 1, "")]
  assert.equal(markGroupEdit(full, "bb", [...group, splice(0, 0, "z")]).flatMap(tx => tx.ops).length, 512)
  assert.throws(() => markGroupEdit(full, "bb", [...group, splice(0, 0, "zz"), splice(0, 1, "")]), /512 operations/)
})

// A letter with one of these marks is charged 32 + 4 + 256, so 584 with both.
test("only the published text is charged, not what a group passes through", () => {
  const base = start("x".repeat(225)), copy = structuredClone(base)
  const long = name => mark(0, 225, "none", name, str("v".repeat(256))), group = [long("bold"), long("link")]
  const history = markGroupEdit(base, "bb", [...group, splice(224, 1, "")]) // 224 * 584 = 130816
  assert.equal(history.length, 2)
  assert.equal(history.flatMap(tx => tx.ops).length, 231)
  assert.deepEqual(observe(history).spans["/t"].map(span => [span.text.length, Object.keys(span.marks)]), [[224, ["bold", "link"]]])
  assert.throws(() => markGroupEdit(base, "bb", group), /charged at most 131072/) // 225 * 584 = 131400
  assert.throws(() => singly(base, "bb", group), /charged at most 131072/)
  assert.deepEqual(base, copy)
})
