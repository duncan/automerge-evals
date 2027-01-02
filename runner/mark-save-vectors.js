// Small marked histories for the six files of the text-documents.js schedule,
// beside those of mark-write-vectors.js and in the same shape. Data only: the
// expected anchors and formatting are worked by hand in
// tests/mark-save-vectors.test.js.
//
// left reaches a replica that has only loaded the file of right, and late one
// that has only loaded the file of next. So whatever a file leaves out because
// it shows nothing is missing when they arrive. Every index counts Unicode
// scalars in its author's view at that point. No edit here is without effect.
import { markEdit } from "./mark-model.js"

const key = "t"
const tagged = value => ({ [value === null ? "null" : typeof value === "string" ? "str" : "bool"]: value })
const splice = (at, count, insert) => ["splice", [key], at, count, insert]
const mark = (start, end, name, expand, value = true) => ["mark", [key], start, end, name, tagged(value), expand]
const unmark = (start, end, name, expand) => ["unmark", [key], start, end, name, expand]

const by = (history, actor, ...edits) => edits.reduce((past, edit) => markEdit(past, actor, edit), history)
const start = (text, ...edits) => by([], "aa", ["put", [key], { text }], ...edits)

// Write a splice as [index, deleted, inserted].
function vector(id, base, { left, right, next, late, last, fresh, ...actors }) {
  const edit = args => typeof args[0] === "number" ? splice(...args) : args
  return { id, base, left: left.map(edit), right: right.map(edit), next: edit(next), late: edit(late), last: edit(last), fresh: edit(fresh), ...actors }
}

// The same name from 13 actors with the same counters. In each, three marks that
// expand at the end lie under a removal that doesn't, so the text shows none of
// them. New text at the end is outside the removals and inside the rest.
function manyPairs() {
  const base = start("ab")
  const branches = Array.from({ length: 13 }, (_, i) => {
    const actor = i.toString(16).padStart(2, "0"), marks = [0, 1, 2].map(n => mark(0, 2, "c", "after", actor + n))
    return by(base, actor, ...marks, unmark(0, 2, "c", "none")).slice(base.length)
  })
  return [...base, ...branches.flat()]
}

export function extraMarkSaveVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  const long = "n".repeat(248)
  return [
    // Neither a leading byte order mark nor a zero byte terminates a field.
    // Losing either also turns a different name into b.
    vector("exact-names", start("x2", mark(0, 1, "b", "none"), mark(0, 1, "\ufeffb", "none", "\ufeffv"), mark(0, 1, "b\0", "none", "v\0z")), {
      left: [[2, 0, "A"]], right: [[2, 0, "C"]],
      next: [4, 0, "N"], late: [3, 0, "L"], last: [6, 0, "Z"], fresh: [7, 0, "F"],
    }),
    // Empty from the start. The file of right has boundaries but no letters. A
    // marked letter arrives and is deleted again, and a later end follows its own.
    vector("bare-marks", start(""), {
      left: [[0, 0, "A"], mark(0, 1, "b", "none")], right: [mark(0, 0, "b", "both", "")],
      next: [0, 1, ""], late: [0, 0, "L"], last: mark(0, 1, "b", "both", ""), fresh: [1, 0, "F"],
    }),
    // Both marked letters are gone from the files of joined and next. R follows
    // one of them and is bold.
    vector("late-into-erased", start("ab", mark(0, 2, "b", "none")), {
      left: [[0, 2, ""]], right: [],
      next: mark(0, 0, "k", "both"), late: [1, 0, "R"], last: [1, 0, "Z"], fresh: mark(1, 2, "b", "before", false),
    }),
    // A removal hides the whole mark from every file before last, and then its
    // letters go too. L arrives between the end of the removal and that of the
    // mark. Later F does the same at a second removal.
    vector("masked", start("1xy2", mark(1, 3, "c", "both", "r"), unmark(1, 3, "c", "none")), {
      left: [[1, 2, ""]], right: [[4, 0, "."]],
      next: mark(1, 1, "c", "after", "g"), late: [3, 0, "L"], last: unmark(1, 2, "c", "none"), fresh: [2, 0, "F"],
    }),
    // Two marks with one name cross in a file without letters. A, B and C arrive
    // in the first alone, in both and in the second alone.
    vector("crossed-erased", start("abcd", mark(0, 3, "c", "none", "r"), mark(1, 4, "c", "none", "g")), {
      left: [[3, 0, "C"], [2, 0, "B"], [1, 0, "A"]], right: [[0, 4, ""]],
      next: [3, 0, "N"], late: mark(0, 0, "c", "both", "w"), last: unmark(1, 2, "c", "none"), fresh: [2, 0, "F"],
    }),
    // Both ends of a late mark follow letters that are gone from the file. Each
    // belongs between a younger and an older sibling there.
    vector("dead-anchors", start("abcd"), {
      left: [[4, 0, "...."], [1, 0, "A"], [4, 0, "C"], [0, 1, ""], [2, 1, ""]], right: [mark(3, 4, "k", "none")],
      next: [1, 0, "N"], late: mark(1, 3, "b", "none"), last: unmark(2, 3, "b", "after"), fresh: [3, 0, "F"],
    }),
    // 00 sorts before the author of the base and moves every index in the actor
    // table. aa is a prefix of aa00. Their marks have the same counters.
    vector("early-actors", start("1x2", mark(1, 2, "c", "none", "r")), {
      leftActor: "00", rightActor: "aa00",
      left: [mark(1, 2, "c", "after", "g"), [2, 0, "A"]], right: [mark(1, 2, "c", "before", "b"), [2, 0, "C"]],
      next: unmark(2, 3, "c", "none"), late: mark(2, 3, "c", "both", "w"), last: [4, 0, "Z"], fresh: unmark(3, 5, "c", "before"),
    }),

    // A writer may compress a column from 256 bytes. The name column has 255 in
    // the base. One more letter makes a run of 128 rows without a name and adds a
    // byte to its length.
    vector("name-edge", start("x".repeat(126), mark(0, 126, long, "none")), {
      left: [[126, 0, "A"]], right: [[1, 0, "C"]],
      next: [0, 1, ""], late: mark(0, 1, "n", "both"), last: [0, 1, "Z"], fresh: mark(0, 2, "n", "after"),
    }),
    // The raw value column has 255 bytes, 252 of them from the mark. C adds one.
    // Deleting a letter, and values that are empty or null, leave it alone.
    vector("value-edge", start("abc", mark(0, 3, "v", "none", "\u{1f4a1}".repeat(63))), {
      left: [[0, 1, ""]], right: [[3, 0, "C"]],
      next: mark(1, 2, "v", "both", ""), late: mark(3, 4, "v", "before", null), last: [2, 0, "\u{1f4a1}"], fresh: unmark(0, 1, "v", "none"),
    }),

    // 64 changes by 16 actors.
    vector("many-pairs", manyPairs(), {
      left: [[2, 0, "A"], unmark(2, 3, "c", "none"), [3, 0, "B"]],
      right: [[0, 1, ""], [0, 1, ""], mark(0, 0, "c", "both", "z"), unmark(0, 0, "c", "after")],
      next: mark(0, 2, "c", "before", "n"), late: [0, 0, "L"], last: [1, 1, ""], fresh: [2, 0, "F"],
    }),
    // 512 operations, 250 of which are deletions without a row.
    vector("full-history", start("x".repeat(250), mark(0, 250, "b", "both")), {
      left: [[0, 250, ""]], right: [unmark(249, 250, "b", "none")],
      next: mark(0, 0, "b", "before", false), late: [250, 0, "L"], last: mark(0, 1, "b", "after", ""), fresh: [1, 0, "FG"],
    }),
  ]
}
