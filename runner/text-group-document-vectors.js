// Small histories of grouped splices for the six files of the text-documents.js
// schedule, after those of text-group-vectors.js and in the same shape. Data
// only: the expected texts and rows are worked by hand in
// tests/text-group-document-vectors.test.js.
//
// left reaches a replica that has only loaded the file of right, and late one
// that has only loaded the file of next. A file keeps erased letters but has no
// row for a deletion, which is only a successor of the letter it names. So these
// depend on what nobody can see in a file: letters that were never shown to
// anyone else, changes that start with deletions and authors who only delete.
//
// A group is a list of splices, each [index, deleted, inserted] here. Every index
// counts Unicode scalars in the text as the splices before it leave it.
import { storedChange } from "./change-input.js"
import { groupEdit } from "./text-group-model.js"
import { groupVectors } from "./text-group-vectors.js"
import { textEdit } from "./text-model.js"

const key = "t"
const on = group => group.map(edit => ["splice", [key], ...edit])
const start = (text, ...groups) => groups.reduce((past, group) => groupEdit(past, "aa", on(group)), textEdit([], "aa", ["put", [key], { text }]))
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i))

// Wrap base changes over 256 canonical bytes in type 2, as groupVectors does.
function vector(id, base, { left, right, next, late, last, fresh }) {
  const input = base.map(({ bytes }) => bytes.length > 512 ? storedChange(bytes) : bytes)
  return { id, base, input, left: left.map(on), right: right.map(on), next: on(next), late: on(late), last: on(last), fresh: on(fresh) }
}

// left erases the x of the base and an a of its own, which leaves b. late types
// B after x, which its author can still see.
const hidden = (id, group) => vector(id, start("[x]"), {
  left: [group], right: [],
  next: [[3, 0, "."], [4, 0, "!"]], late: [[2, 0, "B?"], [3, 1, ""]],
  last: [[3, 3, ""], [3, 0, "c"]], fresh: [[0, 1, ""], [1, 2, "f"]],
})

// Twelve authors type an x, erase it and erase b and c. Half of them erase b
// before they type and c at the end, the others c and then b.
function sharedDeletes() {
  const base = start("abcd")
  const branches = times(12, i => groupEdit(base, i.toString(16).padStart(2, "0"), on(i % 2
    ? [[2, 0, "x"], [2, 2, ""], [1, 1, ""]]
    : [[1, 1, ""], [1, 0, "x"], [1, 2, ""]])).at(-1))
  return [...base, ...branches]
}

// The second change of the base starts far above the first, with 18 deletions
// from right to left. The third starts far above that and only deletes. Every
// counter stays at or below 65535, the largest the witness accepts.
function hiddenStarts() {
  const second = [...times(18, i => [20 - i, 1, ""]), [2, 0, "P"], [3, 1, ""]]
  return groupEdit(groupEdit(start("[abcdefghijklmnopqrst]"), "aa", on(second), 30_000), "aa", on([[1, 1, ""], [0, 1, ""]]), 60_000)
}

// Thirteen authors with the same counters make four changes each. The first two
// leave only the a of the base, and the last two replace it with one letter.
function manyBranches() {
  const base = start("ab")
  const branches = times(13, i => [
    [[1, 0, "xy"], [1, 1, ""]],
    [[2, 1, ""], [1, 1, ""]],
    [[1, 0, "ABCDEFGHIJKLM"[i]], [1, 0, "x"], [1, 1, ""]],
    [[0, 1, ""], [0, 0, "x"], [0, 1, ""]],
  ].reduce((past, group) => groupEdit(past, i.toString(16).padStart(2, "0"), on(group)), base).slice(base.length))
  return [...base, ...branches.flat()]
}

export function groupDocumentVectors(seed) {
  return [
    ...groupVectors(seed),

    // b follows the erased a in the first and the erased x in the second. Both
    // show [b] in joined and [b].! in next, and delete the same letters with the
    // same operations. Late delivery gives [Bb].! and [bB].! respectively.
    hidden("hidden-family", [[2, 0, "ab"], [1, 2, ""]]),
    hidden("hidden-sibling", [[2, 0, "a"], [2, 0, "b"], [1, 1, ""], [2, 1, ""]]),

    // A file lists the deletions of one letter in the order of their IDs. That is
    // not the order of authors, as each letter has two counters, six times each.
    vector("shared-deletes", sharedDeletes(), {
      left: [[[1, 1, ""], [0, 1, ""]]], right: [[[1, 0, "R"], [2, 1, ""]]],
      next: [[0, 0, "N"], [1, 1, ""]], late: [[1, 0, "L"], [0, 1, ""]],
      last: [[0, 2, ""], [0, 0, "Z"]], fresh: [[1, 0, "F"], [0, 1, ""]],
    }),
    // The first row of a change is not its first operation, and the gap before it
    // is not all deletions. last only deletes, and empties the text.
    vector("hidden-starts", hiddenStarts(), {
      left: [[[1, 1, ""], [1, 0, "L"]]], right: [[[1, 0, "R"], [2, 1, ""]]],
      next: [[0, 1, ""], [1, 1, ""], [1, 0, "N"]], late: [[0, 1, ""], [0, 0, "Q"]],
      last: [[1, 2, ""], [0, 1, ""]], fresh: [[0, 0, "F"], [1, 0, "G"], [0, 1, ""]],
    }),
    // bb never types, so no file has a row of its own for it. bc has none before
    // last. Each deletes b with the same counter.
    vector("deletes-only", start("abcdefgh"), {
      left: [[[6, 1, ""], [1, 1, ""], [3, 1, ""]]], right: [[[0, 1, ""], [0, 1, ""], [5, 1, ""]]],
      next: [[2, 1, ""], [0, 1, ""]], late: [[3, 1, ""], [1, 1, ""]],
      last: [[0, 0, "xyz"], [1, 1, ""], [1, 0, "Y"]], fresh: [[2, 1, ""], [0, 1, ""]],
    }),

    // A writer may compress a column from 256 bytes. The letters take 255 in the
    // base, most of them erased. right adds one and erases it in the same group,
    // and joined shows nothing at all.
    vector("text-edge", start("\u{1f4a1}".repeat(63) + "ab", [[65, 0, "c"], [0, 62, ""]]), {
      left: [[[3, 1, ""], [0, 3, ""]]], right: [[[4, 0, "x"], [4, 1, ""]]],
      next: [[0, 0, "\u00e9"], [0, 1, ""]], late: [[1, 1, ""], [1, 0, "L"]],
      last: [[1, 0, "z"], [0, 1, ""]], fresh: [[0, 0, "F"], [1, 1, ""]],
    }),
    // The same for the counters of deletions, without 256 bytes of letters. Every
    // other o is deleted first and the rest after typing xyz, so neighbors differ
    // by 66 or 65, and each difference takes two bytes.
    vector("deletion-edge", start("o".repeat(126), [...times(63, i => [i, 1, ""]), [63, 0, "xyz"], [0, 63, ""], [2, 1, ""]]), {
      left: [[[0, 0, "L"], [1, 2, ""]]], right: [[[1, 0, "R"], [2, 1, ""]]],
      next: [[1, 1, ""], [1, 0, "N"]], late: [[1, 0, "S"], [2, 1, ""]],
      last: [[0, 3, ""], [0, 0, "l"]], fresh: [[0, 0, "F"], [1, 1, ""], [0, 1, ""]],
    }),

    // 512 operations and no deletion, so 512 rows. left and right type a letter
    // at each of the same 16 gaps, from opposite ends. next and late both type at
    // the start, and their letters alternate.
    vector("full-rows", start("-".repeat(415)), {
      left: [times(16, i => [2 * i + 1, 0, "ABCDEFGHIJKLMNOP"[i]])], right: [times(16, i => [16 - i, 0, "abcdefghijklmnop"[i]])],
      next: times(16, () => [0, 0, "."]), late: times(16, () => [0, 0, ":"]),
      last: times(16, i => [479, 0, "0123456789abcdef"[i]]), fresh: times(16, i => [2 * i, 0, "+"]),
    }),
    // 512 operations, half of them deletions. left empties the text from
    // both ends in turn, and late follows its last letter.
    vector("full-operations", start("x".repeat(239) + "\u{1f4a1}"), {
      left: [times(16, i => [i % 2 ? 225 - 15 * i : 0, 15, ""])], right: [],
      next: [[0, 0, "ab"], [0, 1, ""], [1, 0, "c"]], late: [[240, 0, "l"], [239, 1, ""]],
      last: [[0, 3, ""], [0, 0, "m"]], fresh: [[1, 0, "n".repeat(10)], [1, 10, ""], [0, 1, ""]],
    }),
    // 64 changes by 16 actors, with 13 heads in the base.
    vector("full-changes", manyBranches(), {
      left: [[[12, 1, ""], [0, 1, ""]], [[11, 0, "p"], [10, 2, "q"]], [[0, 10, ""], [1, 0, "r"]]],
      right: [[[13, 0, "z"], [13, 1, ""]], [[0, 12, ""], [0, 0, "s"]], [[2, 0, "tu"], [2, 1, ""]], [[1, 1, ""], [0, 1, ""]]],
      next: [[1, 2, ""], [1, 0, "N"]], late: [[1, 0, "L"], [0, 1, ""]],
      last: [[1, 1, ""], [1, 1, ""], [1, 0, "Z"]], fresh: [[0, 1, ""], [1, 0, "F"], [0, 1, ""]],
    }),
  ]
}
