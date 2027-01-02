// Small histories of one root text in which every change is a group of splices.
// Data only: the expected texts are worked by hand in
// tests/text-group-vectors.test.js.
//
// The schedule is that of text-vectors.js. aa creates the base, and where it has
// concurrent branches ab and ac write them. From that base alone bb authors left
// and bc right. bb receives right and authors next, while bc authors late before
// seeing left or next. bc receives both and authors last. bb receives late and
// last. Finally a fresh replica that resumes bb imports everything and authors
// fresh. leftActor and rightActor replace bb and bc.
//
// left and right are lists of groups and the others are one group each. A group
// has 1 to 16 splices, each [index, deleted, inserted] here. Every index counts
// Unicode scalars in the text as the splices before it leave it. A group of
// empty splices writes nothing. The base may hold longer groups: a change does
// not say how many splices made it, so a reader has no such limit.
import { createHash } from "node:crypto"
import { storedChange } from "./change-input.js"
import { groupEdit } from "./text-group-model.js"
import { textCut, textEdit } from "./text-model.js"

const keyOf = history => history[0].ops[0].key
const on = (key, group) => group.map(edit => ["splice", [key], ...edit])
const by = (history, actor, ...groups) =>
  groups.reduce((past, group) => groupEdit(past, actor, on(keyOf(history), group)), history)
const create = (text, key = "t") => textEdit([], "aa", ["put", [key], { text }])
const start = (text, ...groups) => by(create(text), "aa", ...groups)
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
const sizeOf = history => Array.from(textCut(history).observation.state[keyOf(history)].text).length

// A canonical change of more than 256 bytes arrives compressed, as the pinned
// writers would send it. compressed names other changes of the base that do too.
function vector(id, base, { left, right, next, late, last, fresh, compressed = [], ...actors }) {
  const group = edits => on(keyOf(base), edits)
  const input = base.map(({ bytes }, i) => bytes.length > 512 || compressed.includes(i) ? storedChange(bytes) : bytes)
  return { id, base, input, left: left.map(group), right: right.map(group),
    next: group(next), late: group(late), last: group(last), fresh: group(fresh), ...actors }
}

// Three ways to type y between a and b. All read ayb until z arrives there too.
const typed = (id, group) => vector(id, start("ab"), {
  rightActor: "cc", left: [group], right: [[[1, 0, "z"]]],
  next: [[1, 1, ""], [2, 0, "N"]], late: [[2, 0, "LM"], [2, 1, ""]],
  last: [[0, 1, ""], [3, 1, "k"]], fresh: [[1, 2, ""], [1, 0, "f"]],
})

// Two groups of exactly this many canonical bytes: one in the base, always
// compressed, and one live. Each types a run, erases two scalars inside it and
// types again there. Pinned writers that compress do so above 256 bytes.
function sized(bytes) {
  const run = (n, from) => Array.from({ length: n }, (_, i) => String.fromCharCode(from + i % 26)).join("")
  const group = (n, from) => [[1, 0, run(n, from)], [3, 2, ""], [3, 0, "+"]]
  const n = bytes - 126, m = bytes - 132
  return vector(`size-${bytes}`, start("[]", group(n, 97)), {
    compressed: [1], left: [group(m, 65)], right: [[[1, 1, ""], [1, 0, "1"], [2, 0, "2"]]],
    next: [[0, 1, "<"], [3, 1, ""]], late: [[3, 1, ""], [0, 1, ""]],
    last: [[1, 4, ""], [1, 0, "3"]], fresh: [[3, 1, ""], [2, 1, ""]],
  })
}

const times = (n, make) => Array.from({ length: n }, (_, i) => make(i))
const empty = [0, 0, ""]

function seeded(seed) {
  const bytes = Buffer.concat(["a", "b", "c"].map(part => createHash("sha512").update(`text-groups-v1:${seed}:${part}`).digest()))
  const scalars = ["x", "x", "e", "\u0301", "\u00e9", "\u200d", "\ufffc", "\u{1f4a1}"]
  let at = 4
  const take = n => bytes[at++] % n
  const some = n => times(n, () => scalars[take(8)]).join("")
  // The BOM and tilde are part of the key. A slash would test another bug.
  const key = `\ufeff~${bytes.toString("hex", 0, 4)}`
  // Every group types and then erases, in the text as it is by then.
  const edits = {}
  const write = (label, history, actor, groups = 1) => {
    edits[label] = times(groups, () => {
      let size = sizeOf(history)
      const group = ["type", "erase", "any"].map(kind => {
        const from = take(size + 1 - (kind === "erase"))
        const count = kind === "type" ? 0 : Math.min(size - from, kind === "erase" ? 1 + take(2) : take(3))
        const insert = some(kind === "type" ? 1 + take(3) : kind === "erase" ? 0 : take(3))
        size += Array.from(insert).length - count
        return [from, count, insert]
      })
      history = by(history, actor, group)
      return group
    })
    return history
  }
  const base = write("base", create(some(6), key), "aa")
  const left = write("left", base, "bb", 2), right = write("right", base, "bc", 2)
  const next = write("next", join(left, right), "bb"), late = write("late", right, "bc")
  write("fresh", write("last", join(late, next), "bc"), "bb")
  const [[nextEdit], [lateEdit], [lastEdit], [freshEdit]] = [edits.next, edits.late, edits.last, edits.fresh]
  return vector(`seeded-${seed}`, base, {
    left: edits.left, right: edits.right, next: nextEdit, late: lateEdit, last: lastEdit, fresh: freshEdit,
  })
}

export function groupVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  return [
    typed("direct-y", [[1, 0, "y"]]),
    typed("replace-x", [[1, 0, "x"], [1, 1, "y"]]),
    typed("erase-x", [[1, 0, "x"], [1, 1, ""], [1, 0, "y"]]),

    // b still follows the erased a, which has the same counter as B.
    vector("own-survivor", start("[]"), {
      left: [[[1, 0, "ab"], [1, 1, ""]]], right: [[[1, 0, "B"]]],
      next: [[2, 0, "c"], [2, 1, ""], [2, 0, "d"]], late: [[2, 0, "xy"], [2, 1, ""]],
      last: [[3, 1, ""], [1, 1, "E"]], fresh: [[1, 3, ""], [1, 0, "!"], [2, 0, "?"]],
    }),
    // A backspace twice. No text tells it from one deletion of both.
    vector("reverse-delete", start("abcd"), {
      left: [[[2, 1, ""], [1, 1, ""]]], right: [[[2, 0, "R"]]],
      next: [[2, 1, ""], [1, 1, ""], [1, 0, "N"]], late: [[4, 1, ""], [3, 1, ""]],
      last: [[1, 1, ""], [0, 1, ""], [0, 0, "z"]], fresh: [[1, 0, "y"], [0, 1, ""], [0, 0, "x"]],
    }),
    // Each side types after the x that both then delete. A reader that has one
    // must accept the other.
    vector("concurrent-delete", start("[x]"), {
      left: [[[2, 0, "A"], [1, 1, ""], [1, 0, "C"]]], right: [[[2, 0, "!"], [1, 1, ""]]],
      next: [[2, 1, ""], [2, 0, "N"]], late: [[1, 1, ""], [1, 0, "?"]],
      last: [[1, 2, ""], [1, 0, "D"], [3, 0, "E"]], fresh: [[4, 1, ""], [1, 2, ""]],
    }),
    vector("live-positions", start("abcd"), {
      left: [[[0, 0, "XY"], [3, 1, "Z"]]], right: [[[1, 0, "B"]]],
      next: [[0, 1, ""], [4, 2, "Q"]], late: [[5, 0, "!"], [0, 1, ""], [1, 1, ""]],
      last: [[2, 0, "mn"], [1, 2, ""]], fresh: [[5, 0, "."], [0, 1, "w"], [1, 1, ""]],
    }),
    // next and last change nothing at two heads, and must not join them. The
    // other groups have empty splices among real ones.
    vector("all-empty", start("[]"), {
      left: [[[1, 0, ""], [2, 0, ""], empty], [[1, 0, ""], [1, 0, "A"], [2, 0, ""]]],
      right: [[[1, 0, "B"]], [empty, [3, 0, ""]]],
      next: [[4, 0, ""], empty], late: [[2, 0, ""], [2, 0, "C"], [3, 0, ""]],
      last: [empty, [5, 0, ""]], fresh: [[1, 0, "D"], [2, 0, ""], [4, 1, ""]],
    }),
    vector("delete-type", start("[x]"), {
      left: [[[1, 1, ""], [1, 0, "A"]]], right: [[[1, 0, "B"]]],
      next: [[2, 1, ""], [2, 0, "N"]], late: [[2, 1, ""], [2, 0, "L"]],
      last: [[1, 1, ""], [1, 0, "C"], [2, 1, ""]], fresh: [[2, 1, ""], [1, 1, ""], [1, 0, "z"]],
    }),
    // abc typed out of order. Only the bytes tell it from one run.
    vector("inside-run", start("[]"), {
      left: [[[1, 0, "ac"], [2, 0, "b"]]], right: [[[1, 0, "B"]]],
      next: [[3, 0, "12"], [4, 0, "3"]], late: [[2, 0, "ln"], [3, 0, "m"]],
      last: [[5, 2, ""], [5, 0, "x"]], fresh: [[1, 5, ""], [2, 2, ""]],
    }),

    // Groups that leave the text as it was. Each is a change and uses up its
    // counters: otherwise A would be as old as B and come after it.
    vector("net-nothing", start("[x]"), {
      left: [[[2, 0, "Z"], [2, 1, ""]], [[1, 0, "A"]]], right: [[[1, 0, "BC"]]],
      next: [[4, 0, "q"], [4, 1, ""]], late: [[3, 1, ""], [3, 0, "x"]],
      last: [[1, 3, "abc"], [1, 3, "ABC"]], fresh: [[6, 0, "."], [6, 1, ""]],
    }),
    // One deletion takes a scalar of this group and one of the base.
    vector("mixed-delete", start("abcd"), {
      left: [[[1, 0, "XY"], [2, 2, ""], [2, 0, "Z"]]], right: [[[2, 1, ""], [2, 0, "PQ"], [3, 2, ""]]],
      next: [[3, 0, "no"], [2, 3, ""]], late: [[1, 1, ""], [1, 0, "L"], [2, 0, "M"]],
      last: [[1, 3, "R"], [1, 1, ""], [0, 0, "S"]], fresh: [[3, 0, "T"], [1, 2, ""]],
    }),
    // Indices beyond the text before the group, and a text emptied within it.
    vector("grow-and-shrink", start("ab"), {
      left: [[[2, 0, "cd"], [4, 0, "e"], [0, 5, ""], [0, 0, "f"]]], right: [[[0, 2, ""], [0, 0, "g"], [1, 0, "hi"]]],
      next: [[4, 0, "jk"], [6, 0, "l"], [1, 5, ""]], late: [[3, 0, "m"], [4, 0, "n"], [0, 4, ""]],
      last: [[0, 3, ""], [0, 0, "o"]], fresh: [[0, 1, ""], [0, 0, "p"], [1, 0, "q"]],
    }),
    // Edits far apart are not one replacement of everything between them.
    vector("disjoint", start("abcdefgh"), {
      left: [[[0, 1, "A"], [7, 1, "H"]]], right: [[[3, 1, ""], [6, 0, "+"], [1, 0, "-"]]],
      next: [[8, 1, ""], [0, 0, "<"], [5, 2, "~"]], late: [[8, 1, "H"], [0, 1, ""], [2, 0, "BB"]],
      last: [[10, 1, ""], [3, 3, "b"], [0, 2, ""]], fresh: [[5, 1, "h"], [3, 1, "def"], [0, 1, "a"]],
    }),
    // Each of these groups is the same change as a single splice.
    vector("aliases", start("[abc]"), {
      left: [[[1, 0, "X"], [2, 0, "Y"]], [[3, 1, ""], [3, 1, ""]]],
      right: [[[1, 0, "P"], [1, 0, ""], [2, 0, "Q"], [3, 1, ""]], [[2, 0, ""], [2, 1, "R"]]],
      next: [[5, 1, ""], [5, 0, ""]], late: [[3, 0, "s"], [4, 1, ""], [4, 1, ""]],
      last: [[0, 1, "<"], [1, 2, ""]], fresh: [[5, 0, "."], [6, 0, "."]],
    }),
    // Equal scalars replace each other, so only IDs tell what was deleted.
    vector("equal-letters", start("xx"), {
      left: [[[0, 1, "x"], [1, 1, "x"]]], right: [[[1, 0, "!"], [0, 1, ""]]],
      next: [[1, 1, ""], [1, 0, "?"]], late: [[1, 1, "x"], [0, 1, ""]],
      last: [[0, 1, ""], [1, 0, "x"], [2, 1, ""]], fresh: [[1, 1, ""], [0, 1, "x"]],
    }),

    // Sixteen splices in every live group. Empty ones count too.
    vector("sixteen", start("0123456789"), {
      left: [[...times(8, i => [2 * i + 1, 0, "abcdefgh"[i]]), ...times(8, i => [14 - 2 * i, 1, ""])]],
      right: [[...times(15, i => [i % 11, 0, ""]), [5, 0, "R"]]],
      next: times(16, i => i % 2 ? [11, 1, ""] : [11, 0, "."]),
      late: times(16, i => i < 8 ? [11 + i, 0, "x"] : [0, 1, ""]),
      last: [...times(15, () => empty), [10, 8, ""]],
      fresh: times(16, i => i < 10 ? [9 - i, 1, ""] : [0, 0, "fedcba"[i - 10]]),
    }),
    // A change in the base that no list of 16 splices can make.
    vector("long-input", start("abcdefghijklmnopqrst", [...times(17, i => [19 - i, 1, ""]), [3, 0, "Z"], [0, 1, ""]]), {
      left: [[[1, 2, ""], [1, 0, "L"]]], right: [[[3, 0, "R"], [2, 1, ""]]],
      next: [[2, 1, ""], [1, 1, ""]], late: [[0, 1, ""], [2, 0, "S"]],
      last: [[1, 0, "x"], [0, 1, ""]], fresh: [[1, 0, "y"], [2, 0, "z"], [0, 1, ""]],
    }),
    // The base has two heads. An empty group must leave both, and the next group
    // depend on both.
    vector("two-heads", join(by(start("[ab]"), "ab", [[1, 1, ""], [1, 0, "P"]]), by(start("[ab]"), "ac", [[2, 1, ""], [1, 1, ""], [1, 0, "Q"]])), {
      left: [[empty, [4, 0, ""]], [[2, 1, ""], [2, 0, "L"]]], right: [[[2, 0, "R"], [1, 1, ""]]],
      next: [[1, 1, ""], [1, 0, "N"], [2, 1, ""]], late: [[3, 0, "!"], [2, 1, ""], empty],
      last: [[1, 2, ""], [1, 0, "x"], [1, 0, "y"]], fresh: [[2, 1, ""], [2, 0, "z"]],
    }),
    // The second change of the base starts at 62, far above the first, and takes
    // 63 and 64 for two insertions. Signed 64 is the first to need two bytes.
    vector("counter-gap", groupEdit(create("[xy]"), "aa", on("t", [[1, 1, ""], [1, 0, "ab"], [2, 1, ""]]), 62), {
      left: [[[2, 1, ""], [2, 0, "L"]]], right: [[[1, 1, "R"], [1, 1, ""], [2, 0, "S"]]],
      next: [[1, 1, ""], [2, 0, "M"]], late: [[2, 0, "T"], [3, 1, ""]],
      last: [[1, 1, ""], [1, 0, "u"], [2, 1, ""]], fresh: [[0, 1, ""], [1, 1, ""], [0, 1, "v"]],
    }),
    // bb is a prefix of bb00 and sorts before it.
    vector("actor-prefix", start("[]"), {
      leftActor: "bb00", rightActor: "bb",
      left: [[[1, 0, "ab"], [1, 1, ""]], [[2, 0, "e"], [1, 1, ""]]], right: [[[1, 0, "cd"], [1, 1, ""]]],
      next: [[2, 1, ""], [2, 0, "f"]], late: [[2, 0, "g"], [2, 0, "h"]],
      last: [[2, 2, ""], [2, 0, "i"]], fresh: [[3, 1, ""], [1, 2, ""]],
    }),
    // Splices that part an accent from its letter and a flag's two halves.
    vector("scalars", create("ab", "e\u0301"), {
      left: [[[0, 0, "\u{1f4a1}"], [1, 0, "e"], [2, 0, "\u0301"], [2, 1, ""], [2, 1, ""]]],
      right: [[[2, 0, "\u{1d11e}"], [1, 1, "\u00e9"]]],
      next: [[2, 1, "e\u0301"], [4, 1, ""]], late: [[3, 0, "\u{1f1ec}\u{1f1e7}"], [3, 1, ""], [0, 1, "\ufffc"]],
      last: [[1, 1, ""], [3, 0, "\u200d"], [0, 1, "\0"]], fresh: [[2, 2, ""], [3, 0, "\ufeff"], [0, 1, ""]],
    }),

    sized(256),
    sized(257),
    seeded(seed),
  ]
}
