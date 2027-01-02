// Small marked histories for the six files of the text-documents.js schedule,
// beside those of mark-group-vectors.js and in the same shape: every change is a
// group of splices, marks and unmarks. Data only: the expected formatting is in
// tests/mark-group-document-vectors.test.js, checked by an author and a reader
// that share no code with the model.
//
// left reaches a replica that has only loaded the file of right, and late one
// that has only loaded the file of next. A file has a row for each letter and for
// both ends of each mark, erased or not, and none for a deletion. These depend on
// rows that change nothing in sight: where a mark hangs from an erased letter,
// marks around text that one group typed and erased, and marks that cancel.
//
// A group has 1 to 16 edits. Every index counts Unicode scalars in the text as
// the edits before it leave it. The base may hold longer groups.
import { markEdit, markGroupEdit } from "./mark-model.js"

const key = "t"
const tagged = value => ({ [value === null ? "null" : typeof value === "string" ? "str" : "bool"]: value })
const mark = (start, end, name, expand, value = true) => ["mark", start, end, name, tagged(value), expand]
const unmark = (start, end, name, expand) => ["unmark", start, end, name, expand]
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i))

// Write a splice as [index, deleted, inserted]. Edits leave out the path.
const on = group => group.map(edit => {
  const [action, ...rest] = typeof edit[0] === "number" ? ["splice", ...edit] : edit
  return [action, [key], ...rest]
})
const by = (history, actor, ...groups) => groups.reduce((past, group) => markGroupEdit(past, actor, on(group)), history)
const start = (text, ...groups) => by(markEdit([], "aa", ["put", [key], { text }]), "aa", ...groups)

function vector(id, base, { left, right, next, late, last, fresh, ...actors }) {
  return { id, base, left: left.map(on), right: right.map(on), next: on(next), late: on(late), last: on(last), fresh: on(fresh), ...actors }
}

// Type XY, make b bold and erase XY, with the mark before or after the erasure.
// Both show a and a bold b. The mark begins after the erased Y or after a. Two
// letters give it a greater ID than L, so a begin that moves from Y to a passes L.
const begins = (id, group) => vector(id, start("ab"), {
  left: [group], right: [[[2, 0, "."]]],
  next: [[2, 0, "N"]], late: [[1, 0, "L"], [3, 1, "!"]],
  last: [[1, 0, "k"], unmark(3, 4, "b", "none")], fresh: [[2, 0, "F"], [0, 1, ""]],
})
// Erase b with a mark around it, or beside one. The ends have the same settings
// and nothing is in sight between them.
const pairs = (id, group) => vector(id, start("abc"), {
  left: [group], right: [[[3, 0, "."]]],
  next: [[1, 0, "N"], [3, 0, "M"]], late: [[2, 0, "L"], [4, 1, "!"]],
  last: [[3, 0, "k"], mark(0, 1, "i", "none")], fresh: [[2, 0, "F"], [0, 1, ""]],
})

// Thirteen authors with the same counters make four changes each. They mark the
// text, take that back, and then erase all of it. What is typed there later is
// outside the removals and inside every mark.
function manyBranches() {
  const base = start("ab")
  return [...base, ...times(13, i => {
    const actor = i.toString(16).padStart(2, "0")
    return by(base, actor, [[1, 0, "x"], mark(0, 2, "c", "after", actor), [1, 1, ""]], [unmark(0, 1, "c", "none"), [1, 1, ""]],
      [[1, 0, "y"], [0, 1, ""]], [[1, 0, "x"], [0, 2, ""]]).slice(base.length)
  }).flat()]
}

export function extraMarkGroupDocumentVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  return [
    // The files of each pair of twins show the same up to next. Then L arrives,
    // typed after a or b by someone who saw neither the mark nor the erasure. It
    // is plain in one and marked in the other.
    begins("begin-at-erased", [[1, 0, "XY"], mark(3, 4, "b", "none"), [1, 2, ""]]),
    begins("begin-at-visible", [[1, 0, "XY"], [1, 2, ""], mark(1, 2, "b", "none")]),
    pairs("pair-around-erased", [mark(1, 2, "m", "both"), [1, 1, ""]]),
    pairs("pair-beside-erased", [[1, 1, ""], mark(1, 1, "m", "both")]),

    // Two authors mark ranges that cross, with one name and the same counters, and
    // one of them erases it all. A, B, C and D arrive in the first mark, twice in
    // both and in the second. 00 sorts before the author of the base and aa00
    // after it, so their places in the actor table decide who wins B and C.
    vector("crossed-authors", start("abcd"), {
      leftActor: "00", rightActor: "aa00",
      left: [[mark(0, 3, "c", "none", "r"), [0, 4, ""]]], right: [[mark(1, 4, "c", "none", "g"), [4, 0, "x"], [4, 1, ""]]],
      next: [[0, 0, "N"], mark(0, 1, "c", "both", "n")], late: [[3, 0, "C"], [2, 0, "B"], [1, 0, "A"], [6, 0, "D"]],
      last: [unmark(1, 3, "c", "none"), [4, 0, "k"]], fresh: [[3, 0, "F"], [1, 1, ""]],
    }),
    // Nobody types before fresh. left starts with two deletions and has another
    // after its mark, next and late only delete, and last starts with a deletion.
    // Its file shows nothing, and FG is linked because of a letter erased in right.
    vector("marks-between-deletes", start("abcdefgh"), {
      left: [[[6, 1, ""], [0, 1, ""], mark(1, 3, "b", "none"), [2, 1, ""]]],
      right: [[mark(3, 6, "l", "after", "u"), [0, 1, ""], [3, 2, ""]]],
      next: [[2, 1, ""], [0, 1, ""]], late: [[4, 1, ""], [0, 1, ""]],
      last: [[0, 1, ""], mark(0, 0, "i", "both")], fresh: [[0, 0, "F"], [1, 0, "G"]],
    }),
    // A mark and its removal around an X that the same group typed and erased. N
    // is inside the mark alone and L inside both.
    vector("cancelled-erased", start("ab"), {
      left: [[[1, 0, "X"], mark(1, 2, "b", "after"), unmark(1, 2, "b", "none"), [1, 1, ""]]], right: [],
      next: [[0, 1, ""], [0, 0, "N"]], late: [[1, 0, "L"], [2, 1, ""]],
      last: [mark(0, 1, "i", "after"), [1, 0, "k"]], fresh: [[0, 1, ""], [2, 0, "F"]],
    }),
    // Every file before the last one shows a plain ab, and every group is a change.
    // F is bold and italic from two different files, and not linked.
    vector("unseen-styles", start("ab"), {
      left: [[mark(0, 1, "b", "after"), unmark(0, 1, "b", "none")]], right: [[[1, 0, "x"], [1, 1, ""]]],
      next: [mark(0, 1, "i", "after"), unmark(0, 1, "i", "none")], late: [mark(0, 1, "l", "after", "u"), unmark(0, 1, "l", "none")],
      last: [[1, 0, "y"], [1, 1, ""]], fresh: [[1, 0, "F"], [0, 1, ""]],
    }),

    // A writer may compress a column from 256 bytes. The expand flags take one for
    // each run, and 127 empty marks that expand at the beginning make 255 runs. One
    // more mark at the end of the text, where both ends expand, makes 256. k and F
    // depend on flags from such files. The names take more than 256 bytes throughout.
    vector("flag-edge", start("ab", times(127, () => mark(0, 0, "n", "before"))), {
      left: [[[0, 0, "L"], mark(0, 1, "m", "before")]], right: [[mark(2, 2, "n", "both"), [0, 1, ""]]],
      next: [[0, 0, "N"], unmark(1, 2, "m", "none")], late: [[1, 0, "l"], mark(0, 1, "n", "after")],
      last: [[0, 0, "k"], [2, 1, ""]], fresh: [[3, 0, "F"], [0, 1, ""]],
    }),
    // 512 operations: 374 ends of marks, 56 deletions and 81 letters after the
    // text itself. One change of the base starts with 16 deletions and ends with 8.
    // Every live group has 16 edits, and next only deletes.
    vector("full-operations", start("x".repeat(40), [
      ...times(16, () => [24, 1, ""]), ...times(155, i => mark(0, 24, "m", "none", i % 2 === 0)), ...times(8, () => [0, 1, ""]),
    ]), {
      left: [[...times(8, i => [2 * i + 1, 0, "ABCDEFGH"[i]]), ...times(8, i => unmark(2 * i + 1, 2 * i + 2, "m", "none"))]],
      right: [times(16, i => [16 - i, 0, "abcdefghijklmnop"[i]])],
      next: times(16, () => [0, 1, ""]), late: times(16, i => i % 2 ? unmark(0, 32, "k", "none") : mark(0, 32, "k", "after")),
      last: times(8, i => [[23, 1, i % 2 ? "z" : "y"], mark(23, 24, "m", "none", i % 2 === 1)]).flat(),
      fresh: [...times(8, i => [i, 1, ""]), ...times(8, i => [16, 0, ["A", "B", "C", "D", "E", "F", "G", "HI"][i]])],
    }),
    // 64 changes by 16 actors, with 13 heads in the base and no letter in sight.
    vector("full-changes", manyBranches(), {
      left: [[[0, 0, "p"], mark(0, 1, "c", "before", "p")], [[1, 0, "x"], unmark(0, 2, "c", "none"), [1, 1, ""]], [[0, 0, "q"], [1, 1, ""]]],
      right: [[[0, 0, "r"], mark(0, 1, "c", "after", "r")], [[1, 0, "s"], [0, 1, ""]],
        [unmark(0, 1, "c", "none"), [1, 0, "t"]], [[0, 2, ""], mark(0, 0, "c", "both", "z")]],
      next: [[0, 1, ""], [0, 0, "N"]], late: [[0, 0, "L"], mark(0, 1, "l", "after", "u")],
      last: [[1, 0, "k"], unmark(0, 1, "l", "none")], fresh: [[1, 1, ""], [1, 0, "F"]],
    }),
  ]
}
