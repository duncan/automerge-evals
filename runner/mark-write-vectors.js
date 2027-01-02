// Small histories of one root text in which two authors mark, unmark and type,
// one edit per change. Data only: the expected anchors and formatting are worked
// by hand in tests/mark-write-vectors.test.js.
//
// The schedule is that of mark-splice-vectors.js. aa creates the base, and where
// it has concurrent branches ab and ac write them. From that base alone bb
// authors left and bc right. bb receives right and authors next, while bc
// authors late before seeing left or next. bc receives both and authors last. bb
// receives late and last. Finally a fresh replica that resumes bb imports
// everything and authors fresh. leftActor and rightActor replace bb and bc.
// Every index counts Unicode scalars in its author's view at that point. An
// empty splice, or a mark on no text that expands at neither edge, writes nothing.
import { createHash } from "node:crypto"
import { markCut, markEdit } from "./mark-model.js"

const flags = ["before", "after", "both", "none"]
const tagged = value => ({ [value === null ? "null" : typeof value === "string" ? "str" : "bool"]: value })
const splice = (at, count, insert) => ["splice", at, count, insert]
const mark = (start, end, name, expand, value = true) => ["mark", start, end, name, tagged(value), expand]
const unmark = (start, end, name, expand) => ["unmark", start, end, name, expand]

// Edits leave out the path until the text that they edit is known.
const on = (key, [action, ...rest]) => [action, [key], ...rest]
const by = (history, actor, ...edits) =>
  edits.reduce((past, edit) => markEdit(past, actor, on(history[0].ops[0].key, edit)), history)
const start = (text, ...edits) => by(markEdit([], "aa", ["put", ["t"], { text }]), "aa", ...edits)
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
const fork = (base, ab, ac) => join(by(base, "ab", ...ab), by(base, "ac", ...ac))

// Write a splice as [index, deleted, inserted].
function vector(id, base, { left, right, next, late, last, fresh, ...actors }) {
  const edit = args => on(base[0].ops[0].key, typeof args[0] === "number" ? splice(...args) : args)
  return { id, base, left: left.map(edit), right: right.map(edit), next: edit(next), late: edit(late), last: edit(last), fresh: edit(fresh), ...actors }
}

// One author marks and types at both edges. The other types there before seeing
// the mark. Then bold is removed from part of it and added next to it, always
// with the same setting, and both type at edges that someone else made.
const marked = flag => vector(`marked-${flag}`, start("1xy2"), {
  left: [mark(1, 3, "b", flag), [3, 0, "A"], [1, 0, "B"]], right: [[3, 0, "C"], [1, 0, "D"]],
  next: unmark(4, 6, "b", flag), late: mark(4, 5, "b", flag), last: [6, 0, "Z"], fresh: [4, 0, "F"],
})

// Two authors mark one letter and disagree about its end. bc has the greater
// IDs and so the first of the two ends. The same requests by others then follow
// different boundaries.
const ends = (id, left, right) => vector(`ends-${id}-first`, start("ax"), {
  left: [left], right: [right], next: [1, 0, "N"], late: mark(0, 1, "k", "both"), last: mark(1, 2, "k", "none"), fresh: unmark(0, 2, "b", "after"),
})
const bold = mark(0, 1, "b", "after"), link = mark(0, 1, "l", "none", "u")

// A live mark of exactly this many canonical bytes, on both sides of the size
// above which a writer may compress. The others here repeat its name.
function sized(bytes, length) {
  const name = "n".repeat(length), value = "v".repeat(80), long = (from, to, flag) => mark(from, to, name, flag, value)
  return vector(`size-${bytes}`, start("1x2"), {
    left: [long(1, 2, "after")], right: [[2, 0, "C"]],
    next: unmark(1, 3, name, "none"), late: long(2, 3, "none"), last: long(1, 2, "both"), fresh: long(1, 3, "before"),
  })
}

function seeded(seed) {
  const bytes = Buffer.concat(["a", "b"].map(part => createHash("sha512").update(`mark-writes-v1:${seed}:${part}`).digest()))
  const scalars = ["x", "x", "e", "\u0301", "\u00e9", "\u200d", "\ufffc", "\u{1f4a1}"]
  // No two of these names are canonically equal. Another vector has that case.
  const names = ["em", "em", "Em", "e\u0301m"], values = [true, true, false, "", "\u{1f4a1}", null]
  let at = 4
  const take = n => bytes[at++] % n
  const some = n => Array.from({ length: n }, () => scalars[take(8)]).join("")
  // The BOM and tilde are part of the key. A slash would test another bug.
  const key = `\ufeff~${bytes.toString("hex", 0, 4)}`
  const make = {
    mark: (from, to) => mark(from, to, names[take(4)], flags[take(4)], values[take(6)]),
    unmark: (from, to) => unmark(from, to, names[take(4)], flags[take(4)]),
    type: (from, to) => splice(from, to - from, some(take(3))),
  }
  const edits = {}
  const write = (label, history, actor, ...kinds) => {
    edits[label] = kinds.map(kind => {
      const size = Array.from(markCut(history).observation.state[key].text).length, from = take(size + 1)
      const edit = make[kind](from, from + take(Math.min(size - from, kind === "type" ? 2 : 4) + 1))
      history = by(history, actor, edit)
      return edit
    })
    return history
  }
  const any = () => ["mark", "mark", "unmark", "type"][take(4)]
  const base = write("base", markEdit([], "aa", ["put", [key], { text: some(6) }]), "aa", "mark")
  const left = write("left", base, "bb", "mark", "type", "unmark"), right = write("right", base, "bc", "type", "mark", "mark")
  const next = write("next", join(left, right), "bb", any()), late = write("late", right, "bc", any())
  write("fresh", write("last", join(late, next), "bc", any()), "bb", any())
  const [next1, late1, last1, fresh1] = ["next", "late", "last", "fresh"].map(label => edits[label][0])
  const splices = edit => edit[0] === "splice" ? edit.slice(1) : edit
  return vector(`seeded-${seed}`, base, {
    left: edits.left.map(splices), right: edits.right.map(splices), next: splices(next1), late: splices(late1), last: splices(last1), fresh: splices(fresh1),
  })
}

export function markWriteVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  const wide = "\u00e9".repeat(128), value = "\u{1f4a1}".repeat(64)
  return [
    ...flags.map(marked),
    // Bold is removed from four letters, one for each setting, and given back.
    vector("unmarked-flags", start("1a2b3c4d5", mark(0, 9, "b", "none")), {
      left: flags.map((flag, i) => unmark(2 * i + 1, 2 * i + 2, "b", flag)), right: [[8, 0, "D"], [6, 0, "C"], [4, 0, "B"], [2, 0, "A"]],
      next: mark(4, 6, "b", "none"), late: unmark(8, 12, "b", "both"), last: [11, 1, "Z"], fresh: mark(2, 4, "b", "before"),
    }),
    // All four settings on the whole text. Each boundary follows those of earlier
    // marks there that attract it.
    vector("whole-text", start("xy"), {
      left: flags.map(flag => mark(0, 2, flag, flag)), right: [[0, 0, "C"], [3, 0, "D"]],
      next: [4, 0, "N"], late: mark(0, 4, "r", "both"), last: [0, 1, "Z"], fresh: unmark(0, 5, "r", "none"),
    }),

    ends("after", link, bold), ends("none", bold, link),
    // One mark ends where another begins. Typing first gives the beginning the
    // greater ID and so the earlier place.
    vector("meet-end-first", start("1ab2"), {
      left: [mark(1, 2, "e", "after")], right: [mark(2, 3, "k", "before")],
      next: [2, 0, "N"], late: mark(1, 2, "k", "none"), last: unmark(2, 3, "k", "before"), fresh: [3, 0, "F"],
    }),
    vector("meet-begin-first", start("1ab2"), {
      left: [[4, 0, ".."], mark(2, 3, "k", "before")], right: [mark(1, 2, "e", "after")],
      next: [2, 0, "N"], late: mark(1, 3, "e", "none", false), last: unmark(1, 2, "e", "after"), fresh: mark(2, 4, "k", "before", false),
    }),

    // Marks on no text. Each end follows its own beginning. The one that expands
    // at neither edge is no change.
    vector("empty-flags", start("12"), {
      left: flags.map(flag => mark(1, 1, flag, flag)), right: [mark(1, 1, "r", "after"), [1, 0, "C"]],
      next: mark(1, 2, "b", "both"), late: unmark(2, 2, "r", "before"), last: mark(1, 1, "e", "after"), fresh: [2, 0, "F"],
    }),
    vector("empty-text", start(""), {
      left: [mark(0, 0, "b", "both"), [0, 0, "A"]], right: [mark(0, 0, "c", "after"), [0, 0, "C"]],
      next: mark(0, 1, "b", "none"), late: [0, 1, ""], last: mark(0, 0, "b", "before"), fresh: unmark(0, 1, "b", "both"),
    }),
    // Every other edit without effect, on a base that keeps its two heads until
    // right joins them.
    vector("no-ops", fork(start("1x2"), [mark(1, 2, "b", "after")], [mark(1, 2, "l", "none", "u")]), {
      left: [mark(1, 1, "m", "none"), unmark(0, 0, "b", "none")], right: [mark(1, 2, "m", "none")],
      next: mark(3, 3, "b", "none", null), late: unmark(2, 2, "b", "none"), last: [0, 0, ""], fresh: unmark(1, 2, "b", "none"),
    }),
    // The text reads 12 without a mark at every point, and every edit is a change.
    vector("unseen", start("12"), {
      left: [unmark(0, 2, "b", "after"), mark(0, 2, "b", "none", null)], right: [mark(1, 1, "b", "both")],
      next: unmark(0, 1, "b", "before"), late: unmark(1, 2, "b", "none"), last: mark(2, 2, "b", "after", ""), fresh: unmark(0, 2, "b", "both"),
    }),

    // The same mark again and again. Each time it gets boundaries of its own.
    vector("repeated", start("1x2"), {
      left: [mark(1, 2, "b", "after"), mark(1, 2, "b", "after"), mark(1, 2, "b", "none")], right: [mark(1, 2, "b", "before"), [2, 0, "C"]],
      next: unmark(1, 3, "b", "after"), late: mark(1, 2, "b", "before"), last: mark(1, 2, "b", "none"), fresh: mark(1, 2, "b", "both"),
    }),
    vector("toggled", start("1xyz2", mark(1, 4, "b", "after")), {
      left: [unmark(2, 3, "b", "none"), mark(2, 3, "b", "both")], right: [unmark(1, 4, "b", "after"), [4, 0, "C"]],
      next: [3, 0, "N"], late: mark(2, 5, "b", "before"), last: unmark(3, 5, "b", "before"), fresh: mark(0, 7, "b", "none"),
    }),
    // null, false, the empty string and the word null, over each other.
    vector("values", start("abcdefg"), {
      left: [mark(0, 1, "v", "none", null), mark(1, 2, "v", "before", false), mark(2, 3, "v", "after", ""), mark(3, 4, "v", "both", "null")],
      right: [mark(2, 5, "v", "after", false), unmark(0, 2, "v", "none")],
      next: mark(4, 6, "v", "none", ""), late: mark(3, 7, "v", "before"), last: unmark(2, 4, "v", "both"), fresh: mark(0, 3, "v", "none", false),
    }),
    // Of two marks with one counter the greater actor wins. Typing first gives
    // the lesser actor the greater counter.
    vector("overlap-actor", start("abcdef"), {
      left: [mark(0, 4, "c", "none", "r")], right: [mark(2, 6, "c", "none", "b")],
      next: unmark(1, 3, "c", "before"), late: mark(0, 3, "c", "after", "g"), last: unmark(0, 6, "c", "none"), fresh: mark(2, 5, "c", "both", "r"),
    }),
    vector("overlap-counter", start("abcdef"), {
      left: [[6, 0, "."], mark(1, 5, "c", "none", "r")], right: [mark(2, 6, "c", "none", "b")],
      next: unmark(3, 7, "c", "none"), late: mark(0, 6, "c", "after", "r"), last: mark(2, 5, "c", "before", "b"), fresh: unmark(2, 5, "c", "after"),
    }),
    vector("nested", start("abcde"), {
      left: [mark(0, 5, "c", "none", "r"), mark(1, 3, "c", "after", "b")], right: [mark(2, 4, "c", "before", "")],
      next: [3, 0, "N"], late: [2, 1, "L"], last: unmark(1, 4, "c", "both"), fresh: mark(4, 5, "c", "none", "r"),
    }),
    // The base has a mark that later ones cover completely. Its end still
    // attracts new boundaries and text.
    vector("hidden", start("1xy2", mark(1, 3, "b", "none")), {
      left: [unmark(0, 4, "b", "both"), mark(1, 3, "b", "before")], right: [mark(1, 3, "b", "both"), [3, 0, "C"]],
      next: unmark(1, 4, "b", "none"), late: [1, 3, "L"], last: mark(1, 2, "b", "after"), fresh: [2, 0, "F"],
    }),

    // Deleted letters lie next to the marked ones, and then these go too.
    vector("trimmed", start("1abcd2", splice(4, 1, ""), splice(1, 1, "")), {
      left: [mark(1, 3, "m", "none")], right: [[1, 0, "A"], [4, 0, "D"]],
      next: unmark(2, 3, "m", "both"), late: [2, 3, ""], last: mark(1, 2, "m", "before"), fresh: unmark(2, 3, "m", "after"),
    }),
    // One author marks what the other deletes.
    vector("erased", start("1xy2"), {
      left: [mark(1, 3, "b", "both")], right: [[1, 2, ""], [1, 0, "C"]],
      next: [2, 0, "N"], late: mark(1, 2, "b", "after"), last: mark(2, 3, "b", "none"), fresh: mark(0, 4, "b", "both", false),
    }),
    // automerge#1650, with live marks: an end inside the bold draws in text, and
    // here also an empty mark and the end of a removal.
    vector("expired-linked", start("1q2"), {
      left: [mark(1, 2, "b", "after"), mark(1, 2, "l", "none", "u"), [1, 1, ""]], right: [mark(1, 2, "b", "none")],
      next: mark(1, 1, "b", "before"), late: [2, 0, "L"], last: unmark(0, 1, "b", "after"), fresh: [1, 0, "F"],
    }),
    // Two emptied marks cross in one gap. Passing over the first forgets that the
    // second began, so new boundaries follow its end.
    vector("crossed", start("1abc2", mark(1, 3, "p", "before"), mark(2, 4, "q", "before"), splice(1, 3, "")), {
      left: [mark(0, 1, "m", "none")], right: [[1, 0, "C"], mark(1, 1, "m", "both")],
      next: mark(1, 2, "p", "none"), late: [0, 2, "L"], last: mark(0, 1, "m", "after"), fresh: unmark(1, 2, "m", "both"),
    }),

    vector("astral", start("\u{1f4a1}a\u{1f388}c"), {
      left: [mark(0, 1, "b", "after"), mark(2, 3, "l", "none", "u")], right: [[2, 1, "\u{1d122}"]],
      next: [3, 0, "\u{1f680}"], late: mark(2, 4, "b", "before"), last: unmark(0, 3, "b", "none"), fresh: mark(1, 5, "l", "both", "\u{1f4a1}"),
    }),
    // The marks begin and end inside graphemes: on a letter without its accent,
    // on the accent and on a joiner.
    vector("graphemes", start("e\u0301\u{1f469}\u200d\u{1f4bb}"), {
      left: [mark(0, 1, "b", "none"), mark(3, 4, "l", "both", "u")], right: [mark(1, 2, "b", "both", "\u0301"), [1, 0, "\u0300"]],
      next: unmark(2, 5, "l", "none"), late: [2, 1, "\u00e9"], last: mark(4, 5, "b", "none"), fresh: [5, 0, "\u{1f3fd}"],
    }),
    // Canonically equal names, values and text on the same letters. Keep this the
    // only vector with two such names: a binding may keep just one of them in a
    // dictionary.
    vector("equivalent-names", start("1xy2"), {
      left: [mark(1, 3, "\u00e9", "none", "\u00e9")], right: [mark(1, 3, "e\u0301", "none", "e\u0301")],
      next: unmark(1, 2, "\u00e9", "none"), late: [3, 0, "A"], last: mark(2, 4, "e\u0301", "after", "\u00e9"), fresh: [2, 1, "e\u0301"],
    }),

    // The ends have counters 10 and 9, and later two links have 9 and 10.
    vector("counter-9-10", start("1234x5"), {
      left: [[6, 0, "."], mark(4, 5, "l", "none", "u")], right: [mark(4, 5, "b", "after")],
      next: [5, 0, "N"], late: mark(4, 6, "l", "before", "v"), last: unmark(4, 6, "l", "none"), fresh: mark(3, 5, "b", "both", false),
    }),
    // bb is a prefix of bb00 and sorts before it.
    vector("actor-prefix", start("1xy2"), {
      leftActor: "bb00", rightActor: "bb", left: [mark(1, 3, "c", "none", "r")], right: [mark(1, 3, "c", "none", "b")],
      next: [3, 0, "N"], late: unmark(2, 3, "c", "before"), last: mark(1, 2, "c", "after", "b"), fresh: mark(1, 4, "c", "before", "r"),
    }),

    sized(256, 73), sized(257, 74),
    // The name and the value have 256 bytes each, in every mark by any author.
    // The creation and the first mark both take more than 256 bytes too.
    vector("long-marks", start("x".repeat(180), mark(0, 180, wide, "none", value)), {
      left: [mark(0, 180, wide, "after", value)], right: [[90, 1, "C"]],
      next: unmark(0, 90, wide, "none"), late: mark(90, 180, wide, "before", value), last: [90, 90, "Z"], fresh: mark(0, 90, wide, "none", value),
    }),
    seeded(seed),
  ]
}
