// Small histories of one root text with marks, for implementations that only
// read. Each history is complete, in dependency order, and has concurrent
// branches unless its name says otherwise. What each shows is worked by hand in
// tests/mark-model.test.js.
//
// The model writes these inputs, so its choice of gap decides which slots they
// contain. A reader needs no such choice: it must place the recorded slots.
import { createHash } from "node:crypto"
import { markCut, markEdit } from "../runner/mark-model.js"

const yes = { bool: true }
const str = s => ({ str: s })
const put = text => ["put", ["t"], { text }]
const splice = (index, count, insert) => ["splice", ["t"], index, count, insert]
const mark = (start, end, name, value = yes, expand = "none") => ["mark", ["t"], start, end, name, value, expand]
const unmark = (start, end, name, expand = "none") => ["unmark", ["t"], start, end, name, expand]
// One change by this actor for each edit.
const by = (history, actor, ...edits) => edits.reduce((h, edit) => markEdit(h, actor, edit), history)
const start = (text, ...edits) => by([], "aa", put(text), ...edits)
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
// Advance an actor's counters by two without changing what the text shows.
const pad = (history, actor) => by(history, actor, splice(0, 0, "!"), splice(0, 1, ""))

// Someone who sees the mark over b types at both of its edges.
function typed(expand) {
  const base = start("abc", mark(1, 2, "b", yes, expand))
  return join(by(base, "bb", splice(2, 0, "E"), splice(1, 0, "S")), by(base, "bc", splice(0, 1, "A")))
}

// Someone who does not see the mark types at both of its edges. Only the order
// of the IDs decides which side of a boundary each scalar is on.
function beside(expand, later) {
  const base = start("abc"), marked = by(later ? base : pad(base, "bb"), "bb", mark(1, 2, "b", yes, expand))
  return join(marked, by(later ? pad(base, "bc") : base, "bc", splice(2, 0, "E"), splice(1, 0, "S")))
}

// A change of exactly this many canonical bytes. Writers that compress do so
// above 256.
function sized(bytes) {
  const base = start("ab"), value = "abcdefghijklmnopqrstuvwxyz".repeat(8).slice(0, bytes - 102)
  return join(by(base, "bb", mark(0, 1, "n", str(value))), by(base, "bc", splice(1, 0, "!")))
}

function seeded(seed) {
  let draw = 0
  const pick = list => list[createHash("sha256").update(`marks-v1:${seed}:${draw++}`).digest().readUInt32BE() % list.length]
  const upTo = n => pick(Array.from({ length: n + 1 }, (_, i) => i))
  const key = `\ufeff~${createHash("sha256").update(`marks-v1:${seed}`).digest("hex").slice(-8)}`
  const scalars = ["x", "x", "e", "\u0301", "\u00e9", "\ufffc", "\u{1f4a1}"]
  const write = n => Array.from({ length: n }, () => pick(scalars)).join("")
  const expands = ["before", "after", "both", "none"], values = [yes, yes, { bool: false }, { null: null }, str(""), str("true"), str("\u{1f4a1}")]
  const actors = ["bb", "bb00", "bc"]
  const edit = (h, actor) => {
    const size = [...markCut(h).observation.state[key].text].length
    const from = upTo(size), to = from + upTo(Math.min(5, size - from))
    const name = pick(["b", "b", "\u00e9", "e\u0301"])
    return markEdit(h, actor, pick([
      ["splice", [key], from, Math.min(2, to - from), write(upTo(2))],
      ["mark", [key], from, to, name, pick(values), pick(expands)],
      ["mark", [key], from, to, name, pick(values), pick(expands)],
      ["unmark", [key], from, to, name, pick(expands)],
    ]))
  }
  let base = markEdit([], "aa", ["put", [key], { text: write(8) }])
  base = markEdit(base, "aa", ["mark", [key], 1, 6, "b", yes, pick(expands)])
  const replicas = actors.map(() => base)
  for (let round = 0; round < 3; round++) {
    for (const [i, actor] of actors.entries()) replicas[i] = edit(edit(replicas[i], actor), actor)
    const to = pick([0, 1, 2]), from = (to + pick([1, 2])) % 3
    replicas[to] = join(replicas[to], replicas[from])
  }
  return edit(join(...replicas), pick(actors))
}

function fixed() {
  const abc = start("abcdef"), bold = start("abcdef", mark(0, 6, "b")), xy = start("[xy]")
  const sides = start("ab", mark(0, 2, "b"))
  const linked = start("aqz", mark(1, 2, "b", yes, "after"), mark(1, 2, "link", str("u")), splice(1, 1, ""))
  return {
    // An empty text reports no span, and no mark either.
    plain: join(by(start(""), "bb", splice(0, 0, "ab")), by(start(""), "bc", splice(0, 0, "c"))),
    overlap: join(by(abc, "bb", mark(1, 4, "b")), by(abc, "bc", mark(2, 6, "i")), by(abc, "bd", mark(4, 5, "b"))),
    // Positions in scalars, one of them between a letter and its accent.
    scalars: join(by(start("\u{1f4a1}e\u0301\u{1f4a1}z"), "bb", mark(1, 2, "b"), mark(3, 4, "i")),
      by(start("\u{1f4a1}e\u0301\u{1f4a1}z"), "bc", splice(1, 0, "\u{1d11e}"))),

    // false and the empty string are values, and a string is not a boolean.
    values: join(by(abc, "bb", mark(0, 1, "v", { bool: false }), mark(1, 2, "v", str("")), mark(2, 3, "v")),
      by(abc, "bc", mark(3, 4, "v", str("true")), mark(4, 5, "v", str("null")), mark(5, 6, "v", { null: null }))),
    names: join(
      by(start("ab"), "bb", mark(0, 2, "\u00e9"), mark(0, 1, "b"), mark(0, 1, "10"), mark(1, 2, "B"), mark(1, 2, "\ufeffb")),
      by(start("ab"), "bc", mark(0, 1, "e\u0301"), mark(1, 2, "b "), mark(0, 1, "a/~b"), mark(0, 1, "\0"), mark(0, 2, "\ufffc"))),

    // The older value returns where the newer mark ends.
    nested: join(by(start("abcdef", mark(0, 5, "b", str("old"))), "bb", mark(1, 3, "b", str("new"))),
      by(start("abcdef", mark(0, 5, "b", str("old"))), "bc", splice(2, 0, "!"))),
    // Equal values meet, so their boundary does not show.
    "equal-nested": join(by(bold, "bb", mark(1, 3, "b"), mark(5, 6, "b", str("x"))), by(bold, "bc", mark(2, 5, "b"))),
    // The mark that began first ends last, or first.
    crossed: join(by(abc, "bb", mark(0, 4, "b", str("1"))), by(pad(abc, "bc"), "bc", mark(2, 6, "b", str("2")), mark(1, 5, "b", str("3")))),
    unmarked: join(by(bold, "bb", unmark(2, 4, "b"), mark(3, 4, "b", str("x"))), by(bold, "bc", mark(1, 3, "i"))),
    // bb's unmark hides the older bold and the concurrent mark with a lesser ID.
    "unmark-wins": join(by(pad(bold, "bb"), "bb", unmark(1, 4, "b")), by(bold, "bc", mark(2, 5, "b", str("x")))),
    "unmark-loses": join(by(bold, "bb", unmark(1, 4, "b")), by(pad(bold, "bc"), "bc", mark(2, 5, "b", str("x")))),

    "equal-counters": join(by(abc, "bb", mark(0, 4, "b", str("bb"))), by(abc, "bc", mark(2, 6, "b", str("bc")))),
    "greater-counter": join(by(pad(abc, "bb"), "bb", mark(0, 4, "b", str("bb"))), by(abc, "bc", mark(2, 6, "b", str("bc")))),
    "longer-actor": join(by(abc, "bb", mark(0, 4, "b", str("bb"))), by(abc, "bb00", mark(2, 6, "b", str("bb00")))),
    // IDs 9@bc and 10@bb.
    "counter-9-10": join(by(start("abcdefg"), "bb", splice(7, 0, "."), mark(0, 4, "b", str("10"))),
      by(start("abcdefg"), "bc", mark(2, 6, "b", str("9")))),
    "many-actors": join(...Array.from({ length: 12 }, (_, i) => by(abc, `c${i.toString(16)}`, mark(i % 6, 6, "b", str(`${i}`))))),

    ...Object.fromEntries(["none", "before", "after", "both"].map(e => [`typed-${e}`, typed(e)])),
    ...Object.fromEntries(["none", "both"].flatMap(e => [false, true].map(l => [`beside-${e}-${l ? "later" : "earlier"}`, beside(e, l)]))),

    // No text lands between the two slots of an empty range, even one that expands.
    "empty-ranges": join(
      by(start("ab"), "bb", mark(1, 1, "x", yes, "before"), mark(1, 1, "y", yes, "after"), mark(1, 1, "z", yes, "both"), splice(1, 0, "L")),
      by(start("ab"), "bc", splice(1, 0, "R"))),
    "empty-text": join(by(start("", mark(0, 0, "b", yes, "both")), "bb", splice(0, 0, "x")), by(start("", mark(0, 0, "b", yes, "both")), "bc", mark(0, 0, "i", yes, "after"))),
    // Nothing remains of the word. What bc typed inside it is still marked.
    emptied: join(by(sides, "bb", splice(0, 2, "")), by(sides, "bc", splice(1, 0, "!"), splice(3, 0, "?"))),
    // Three of the six slots follow scalars that the other branch deletes.
    "deleted-anchors": join(by(xy, "bb", splice(0, 2, "")), by(xy, "bc", mark(1, 3, "b"), mark(2, 4, "i"), mark(0, 2, "u"))),
    // Typed after the begin of a mark on deleted text and before its end.
    "deleted-bold": join(by(linked, "bb", splice(1, 0, "i")), by(linked, "bc", splice(1, 1, "Z"))),

    "size-256": sized(256),
    "size-257": sized(257),
    longest: join(by(start("ab"), "bb", mark(0, 2, "\u00e9".repeat(128), str("\u{1f4a1}".repeat(64)))), by(start("ab"), "bc", splice(1, 1, ""))),
  }
}

export function markVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  return Object.entries({ ...fixed(), [`seeded-${seed}`]: seeded(seed) }).map(([id, history]) => ({ id, history }))
}
