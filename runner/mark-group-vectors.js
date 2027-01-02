// Small histories of one root text in which every change is a group of splices,
// marks and unmarks. Data only: the expected anchors and formatting are worked
// by hand in tests/mark-group-vectors.test.js.
//
// The schedule is that of mark-splice-vectors.js. aa creates the base, and where
// it has concurrent branches ab and ac write them. From that base alone bb
// authors left and bc right. bb receives right and authors next, while bc
// authors late before seeing left or next. bc receives both and authors last. bb
// receives late and last. Finally a fresh replica that resumes bb imports
// everything and authors fresh. leftActor and rightActor replace bb and bc.
//
// left and right are lists of groups and the others are one group each. A group
// has 1 to 16 edits. Every index counts Unicode scalars in the text as the edits
// before it leave it. An empty splice, or a mark on no text that expands at
// neither edge, writes nothing, and a group of only those is no change. The base
// may hold longer groups: a change does not say how many edits made it.
import { createHash } from "node:crypto"
import { markCut, markEdit, markGroupEdit } from "./mark-model.js"

const flags = ["before", "after", "both", "none"]
const tagged = value => ({ [value === null ? "null" : typeof value === "string" ? "str" : "bool"]: value })
const mark = (start, end, name, expand, value = true) => ["mark", start, end, name, tagged(value), expand]
const unmark = (start, end, name, expand) => ["unmark", start, end, name, expand]
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i))

// Write a splice as [index, deleted, inserted]. Edits leave out the path.
const on = (key, group) => group.map(edit => {
  const [action, ...rest] = typeof edit[0] === "number" ? ["splice", ...edit] : edit
  return [action, [key], ...rest]
})
const keyOf = history => history[0].ops[0].key
const by = (history, actor, ...groups) =>
  groups.reduce((past, group) => markGroupEdit(past, actor, on(keyOf(history), group)), history)
const create = (text, key = "t") => markEdit([], "aa", ["put", [key], { text }])
const start = (text, ...groups) => by(create(text), "aa", ...groups)
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]

function vector(id, base, { left, right, next, late, last, fresh, ...actors }) {
  const group = edits => on(keyOf(base), edits)
  return { id, base, left: left.map(group), right: right.map(group),
    next: group(next), late: group(late), last: group(last), fresh: group(fresh), ...actors }
}

// The same two edits in either order. Only a mark that is there already takes in
// what is typed at its edge.
const typed = (id, group) => vector(id, start("ab"), {
  left: [group], right: [[[1, 0, "Z"], mark(0, 1, "i", "none")]],
  next: [[2, 0, "N"], unmark(3, 4, "b", "before")], late: [mark(1, 3, "i", "after"), [3, 0, "L"]],
  last: [[6, 0, "k"], unmark(1, 3, "i", "none")], fresh: [[3, 1, ""], [3, 0, "f"], mark(6, 7, "b", "none")],
})

// Both orders show a and a linked c. The link begins on either side of the
// deleted b, and so does or does not take in the X that someone else typed there.
const linked = (id, group) => vector(id, start("abc"), {
  left: [group], right: [[[2, 0, "X"]]],
  next: [[1, 0, "N"], mark(0, 2, "b", "after")], late: [[1, 1, ""], [1, 0, "L"], unmark(0, 2, "b", "none")],
  last: [[3, 1, ""], [3, 0, "k"]], fresh: [[0, 1, ""], [4, 0, "."]],
})

// Bold a, then put an X in its place. Once a is gone nobody can join its mark,
// even if that happened a moment ago in the same change.
const replaced = (id, group) => vector(id, start("ab"), {
  left: [group], right: [[[1, 0, "Z"]]],
  next: [[1, 0, "N"], unmark(2, 3, "b", "after")], late: [mark(1, 3, "i", "none"), [1, 1, ""]],
  last: [[2, 0, "k"], [3, 1, "m"]], fresh: [[0, 2, ""], mark(0, 1, "i", "before")],
})

// Both groups show a plain or a bold a, and each leaves an older mark under it
// that text typed at the edge can join.
const covered = (id, group) => vector(id, start("ab"), {
  left: [group], right: [[[2, 0, "Z"]]],
  next: [[1, 0, "N"], [2, 0, "M"]], late: [mark(1, 2, "i", "both"), [1, 0, "L"]],
  last: [unmark(1, 3, "b", "none"), [1, 2, ""]], fresh: [[1, 0, "F"], [4, 0, "G"]],
})

// Nobody sees the X or its mark, but Z lies between the two ends.
const erased = (id, flag) => vector(id, start("ab"), {
  left: [[[1, 0, "X"], mark(1, 2, "b", flag), [1, 1, ""]]], right: [[[1, 0, "Z"]]],
  next: [[2, 0, "N"], [1, 0, "M"]], late: [[1, 1, ""], [1, 0, "L"]],
  last: [mark(1, 3, "i", "after"), [3, 0, "k"]], fresh: [[0, 1, ""], unmark(0, 2, "i", "none"), [5, 0, "F"]],
})

// Two authors mark one letter and type after it. Whose end comes first decides
// what that text joins.
const opposed = (id, left, right) => vector(id, start("ax"), {
  left: [[left, [1, 0, "A"]]], right: [[right, [1, 0, "C"]]],
  next: [[2, 0, "N"], mark(2, 3, "b", "none")], late: [mark(0, 2, "k", "both"), [2, 0, "L"]],
  last: [unmark(0, 3, "l", "before"), [0, 1, ""]], fresh: [[0, 0, "F"], mark(0, 1, "i", "none")],
})
const bold = mark(0, 1, "b", "after"), link = mark(0, 1, "l", "none", "u")

// bb types an X in bold text and makes it bold too, while bc removes bold from
// everything it sees. The greater ID wins, so what bc types first matters. This
// pins the encoding. It does not say what either of them wanted.
const cleared = (id, ...first) => vector(id, start("ab", [mark(0, 1, "b", "after")]), {
  left: [[[1, 0, "X"], mark(1, 2, "b", "both")]], right: [[...first, unmark(0, 2, "b", "none")]],
  next: [[2, 0, "N"], mark(1, 3, "i", "after")], late: [mark(1, 2, "b", "before"), [1, 0, "L"]],
  last: [unmark(1, 4, "b", "after"), [4, 1, ""]], fresh: [[4, 0, "F"], [0, 1, ""]],
})

// A live group of exactly this many canonical bytes, on both sides of the size
// above which a writer may compress. It marks, types in the mark and erases.
function sized(bytes, n) {
  const run = times(n, i => String.fromCharCode(97 + i % 26)).join("")
  return vector(`size-${bytes}`, start("1X2"), {
    left: [[mark(1, 2, "b", "after"), [2, 0, run], [3, 1, ""]]], right: [[[2, 0, "C"], unmark(0, 1, "b", "both")]],
    next: [[2, n - 1, "N"], [3, 1, ""]], late: [[3, 0, "L"], mark(2, 3, "b", "none")],
    last: [unmark(1, 3, "b", "none"), [1, 2, ""]], fresh: [[1, 0, "F"], [1, 1, "G"]],
  })
}

function seeded(seed) {
  const bytes = Buffer.concat(["a", "b", "c", "d"].map(part => createHash("sha512").update(`mark-groups-v1:${seed}:${part}`).digest()))
  const scalars = ["x", "x", "e", "\u0301", "\u00e9", "\u200d", "\ufffc", "\u{1f4a1}"]
  // No two of these names are canonically equal. Another vector has that case.
  const names = ["em", "em", "Em", "e\u0301m"], values = [true, true, false, "", "\u{1f4a1}", null]
  let at = 4
  const take = n => bytes[at++] % n
  const some = n => times(n, () => scalars[take(8)]).join("")
  // The BOM and tilde are part of the key. A slash would test another bug.
  const key = `\ufeff~${bytes.toString("hex", 0, 4)}`
  const make = {
    mark: (from, to) => mark(from, to, names[take(4)], flags[take(4)], values[take(6)]),
    unmark: (from, to) => unmark(from, to, names[take(4)], flags[take(4)]),
    type: from => [from, 0, some(1 + take(2))],
    erase: (from, to) => [from, to - from, some(take(2))],
  }
  // Every group marks, types and erases in some order, and may remove a mark.
  const orders = [["mark", "type", "erase"], ["type", "mark", "erase"], ["type", "erase", "mark"], ["mark", "erase", "type"],
    ["mark", "unmark", "type", "erase"], ["type", "mark", "unmark", "erase"]]
  const edits = {}
  const write = (label, history, actor, groups = 1) => {
    edits[label] = times(groups, () => {
      const group = []
      let size = Array.from(markCut(history).observation.state[key].text).length
      for (const kind of orders[take(6)]) {
        const from = take(size + 1), edit = make[kind](from, from + take(Math.min(size - from, kind === "erase" ? 2 : 4) + 1))
        if (typeof edit[0] === "number") size += Array.from(edit[2]).length - edit[1]
        group.push(edit)
      }
      history = by(history, actor, group)
      return group
    })
    return history
  }
  const base = write("base", create(some(6), key), "aa")
  const left = write("left", base, "bb", 2), right = write("right", base, "bc", 2)
  const next = write("next", join(left, right), "bb"), late = write("late", right, "bc")
  write("fresh", write("last", join(late, next), "bc"), "bb")
  const [[next1], [late1], [last1], [fresh1]] = [edits.next, edits.late, edits.last, edits.fresh]
  return vector(`seeded-${seed}`, base, { left: edits.left, right: edits.right, next: next1, late: late1, last: last1, fresh: fresh1 })
}

export function markGroupVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  const long = "v".repeat(256), none = [0, 0, ""]
  return [
    typed("mark-type", [mark(1, 2, "b", "before"), [1, 0, "X"]]),
    typed("type-mark", [[1, 0, "X"], mark(2, 3, "b", "before")]),
    linked("delete-link", [[1, 1, ""], mark(1, 2, "l", "none", "u")]),
    linked("link-delete", [mark(2, 3, "l", "none", "u"), [1, 1, ""]]),
    replaced("replace-marked", [mark(0, 1, "b", "both"), [0, 1, "X"]]),
    replaced("delete-marked", [mark(0, 1, "b", "both"), [0, 1, ""], [0, 0, "X"]]),
    covered("mark-unmark", [mark(0, 1, "b", "after"), unmark(0, 1, "b", "none")]),
    covered("unmark-mark", [unmark(0, 1, "b", "none"), mark(0, 1, "b", "after")]),
    erased("erased-mark", "none"), erased("erased-mark-both", "both"),
    opposed("link-against-bold", link, bold), opposed("bold-against-link", bold, link),
    cleared("clear-first"), cleared("clear-last", [2, 0, "!?"]),

    // The second mark of each letter follows the boundary that the first one just
    // made. Resolved against the old text, both would follow the letter, and N
    // could not be bold without a link.
    vector("two-ends", start("1a2b3"), {
      left: [[mark(1, 2, "l", "none", "u"), mark(1, 2, "b", "after"), mark(3, 4, "p", "before"), mark(3, 4, "r", "none")]],
      right: [[[2, 0, "Y"], [4, 0, "Z"]]],
      next: [[2, 0, "N"], [5, 0, "M"]], late: [mark(2, 5, "b", "both"), [2, 0, "L"]],
      last: [unmark(1, 3, "l", "none"), [3, 1, ""]], fresh: [[3, 0, "F"], mark(9, 10, "b", "none")],
    }),
    // Begins that disagree. N joins both marks or neither.
    vector("two-starts", start("xa"), {
      left: [[mark(1, 2, "p", "before"), [1, 0, "A"]]], right: [[mark(1, 2, "s", "none"), [1, 0, "C"]]],
      next: [[2, 0, "N"], unmark(3, 4, "s", "both")], late: [[2, 0, "L"], mark(1, 2, "s", "before")],
      last: [[5, 1, ""], [5, 0, "k"]], fresh: [[0, 1, ""], [2, 0, "F"]],
    }),
    // Red and then blue, for each pair of settings that matters. All four letters
    // are blue. At the edges blue comes first, then red, and then neither.
    vector("same-name", start("1a2b3c4d5"), {
      left: [[["both", "both"], ["both", "none"], ["none", "both"], ["none", "none"]].flatMap(([red, blue], i) =>
        [mark(2 * i + 1, 2 * i + 2, "c", red, "r"), mark(2 * i + 1, 2 * i + 2, "c", blue, "b")])],
      right: [[[8, 0, "D"], [6, 0, "C"], [4, 0, "B"], [2, 0, "A"]]],
      next: [[11, 0, "w"], [8, 0, "z"], [5, 0, "y"], [4, 0, "x"], [1, 0, "v"]],
      late: [mark(0, 13, "c", "none", "g"), [13, 0, "."]],
      last: [unmark(0, 18, "c", "none"), [6, 1, ""]], fresh: [mark(6, 7, "c", "before", "r"), [6, 0, "F"]],
    }),
    // Two marks side by side look like one, until N comes between them.
    vector("adjacent", start("ab"), {
      left: [[mark(0, 1, "b", "none"), mark(1, 2, "b", "none")]], right: [[[1, 0, "Z"], [0, 0, "Y"]]],
      next: [[2, 0, "N"], [5, 0, "M"]], late: [mark(0, 4, "b", "none"), [4, 0, "L"]],
      last: [unmark(2, 3, "b", "none"), [3, 1, ""]], fresh: [[3, 0, "F"], [7, 0, ""]],
    }),

    // A mark on no text is not a style for what is typed next. One that expands
    // at neither edge does not even use an ID.
    vector("empty-marks", start("ab"), {
      left: [[mark(1, 1, "b", "both"), mark(1, 1, "b", "none"), [1, 0, "X"]]], right: [[[1, 0, "Z"], mark(1, 2, "b", "both")]],
      next: [mark(2, 2, "e", "before"), [2, 0, "N"]], late: [[3, 0, "L"], mark(4, 4, "b", "after"), [4, 0, "M"]],
      last: [[2, 2, ""], [2, 0, "k"]], fresh: [mark(0, 6, "b", "none"), [6, 0, "F"], unmark(6, 7, "b", "both")],
    }),
    vector("empty-text", start(""), {
      left: [[mark(0, 0, "b", "both"), [0, 0, "A"], mark(0, 1, "b", "none")]], right: [[[0, 0, "C"], unmark(0, 1, "b", "after")]],
      next: [[2, 0, "N"], [0, 1, ""]], late: [[0, 1, ""], mark(0, 0, "b", "before")],
      last: [[0, 1, ""], [0, 0, "k"]], fresh: [[1, 0, "F"], mark(0, 2, "b", "none")],
    }),
    // Groups without effect at two heads, in the base and before last, and edits
    // without effect around a real one.
    vector("all-empty", join(by(start("1x2"), "ab", [mark(1, 2, "b", "after")]), by(start("1x2"), "ac", [mark(1, 2, "l", "none", "u")])), {
      left: [[[1, 0, ""], mark(1, 1, "m", "none"), unmark(0, 0, "b", "none")], [mark(3, 3, "m", "none"), [2, 0, "A"], none]],
      right: [[mark(2, 2, "e", "none"), unmark(3, 3, "b", "none")]],
      next: [[4, 0, ""], unmark(4, 4, "b", "none")], late: [none, mark(1, 2, "m", "none")],
      last: [mark(0, 0, "b", "none", null), [4, 0, ""]], fresh: [[1, 0, "F"], unmark(0, 0, "m", "none")],
    }),
    // The same edit again, or one that changes nothing in sight, still gets
    // boundaries of its own. F is bold because of a mark covered long before.
    vector("repeated", start("1x2"), {
      left: [[mark(1, 2, "b", "after"), mark(1, 2, "b", "after"), unmark(0, 1, "b", "none"), mark(1, 2, "b", "none")]], right: [[[2, 0, "C"]]],
      next: [[2, 0, "N"], [2, 1, ""], [2, 0, "M"]], late: [unmark(1, 2, "b", "before"), unmark(1, 2, "b", "before")],
      last: [mark(1, 3, "b", "none"), [1, 2, ""]], fresh: [[1, 0, "F"], mark(2, 3, "i", "after")],
    }),
    // No mark ever shows, and every group is a change.
    vector("unseen", start("12"), {
      left: [[unmark(0, 2, "b", "after"), mark(0, 2, "b", "none", null), mark(1, 1, "b", "both")]], right: [[[1, 0, "C"]]],
      next: [mark(0, 1, "b", "after"), unmark(0, 1, "b", "none")], late: [[1, 1, ""], mark(0, 2, "b", "none", null)],
      last: [[1, 0, "k"], unmark(1, 2, "b", "after")], fresh: [unmark(0, 1, "b", "before"), [2, 1, ""], [2, 0, "F"]],
    }),

    // Y looks the same at the head and after the emptied mark. Only the second
    // puts it after the Z typed there.
    vector("emptied", start("abc"), {
      left: [[mark(0, 2, "m", "none"), [0, 2, ""], [0, 0, "Y"]]], right: [[[2, 0, "X"], [0, 0, "Z"]]],
      next: [mark(1, 2, "m", "both"), [2, 0, "N"]], late: [unmark(1, 3, "m", "after"), [3, 1, ""]],
      last: [[1, 2, ""], [1, 0, "k"]], fresh: [mark(0, 2, "m", "before"), [2, 0, "F"]],
    }),
    // Two emptied marks cross in the gap where both authors write.
    vector("erased-slots", start("1abc2", [mark(1, 3, "p", "before"), mark(2, 4, "q", "before"), [1, 3, ""]]), {
      left: [[mark(0, 1, "m", "after"), [1, 0, "A"], mark(1, 2, "m", "before")]], right: [[[1, 0, "C"], unmark(1, 2, "p", "both")]],
      next: [[2, 0, "N"], mark(0, 4, "q", "after")], late: [[1, 1, ""], mark(1, 1, "p", "both"), [1, 0, "L"]],
      last: [[1, 3, ""], [1, 0, "k"]], fresh: [unmark(0, 2, "m", "none"), [2, 0, "F"]],
    }),
    // Positions that are right only after the edits before them.
    vector("live-positions", start("abcd"), {
      left: [[[0, 1, ""], mark(0, 2, "b", "none"), [3, 0, "XY"], mark(3, 5, "i", "after")]], right: [[[4, 0, "Z"], mark(0, 1, "b", "none")]],
      next: [[5, 1, ""], [3, 0, "N"], unmark(4, 6, "i", "before")], late: [[1, 2, ""], mark(1, 3, "b", "after")],
      last: [[4, 0, "k"], [0, 1, ""]], fresh: [mark(0, 4, "b", "none", false), [4, 0, "F"]],
    }),
    // Each of these groups is the same change as a single edit.
    vector("aliases", start("1xy2", [mark(1, 3, "b", "before")]), {
      left: [[[1, 0, "A"], mark(2, 2, "b", "none"), [2, 1, ""]]], right: [[[3, 0, "C"], [4, 0, "D"]]],
      next: [[3, 1, ""], [3, 1, ""]], late: [none, mark(0, 1, "i", "none")],
      last: [[4, 0, "k"], [4, 0, ""], [5, 0, "m"]], fresh: [unmark(0, 1, "i", "none"), unmark(5, 5, "i", "none")],
    }),

    // All four settings on the whole text, in one change.
    vector("whole-text", start("xy"), {
      left: [flags.map(flag => mark(0, 2, flag, flag))], right: [[[2, 0, "D"], [0, 0, "C"]]],
      next: [[3, 0, "N"], [1, 0, "M"]], late: [unmark(0, 4, "before", "before"), unmark(0, 4, "none", "none")],
      last: [unmark(0, 6, "none", "before"), mark(0, 1, "r", "both")], fresh: [[1, 1, ""], [1, 0, "F"]],
    }),
    vector("unmark-flags", start("1a2b3c4d5", [mark(0, 9, "b", "none")]), {
      left: [flags.map((flag, i) => unmark(2 * i + 1, 2 * i + 2, "b", flag))], right: [[[2, 0, "A"], [5, 0, "B"], [8, 0, "C"], [11, 0, "D"]]],
      next: [[2, 0, "w"], [6, 0, "x"], [10, 0, "y"], [14, 0, "z"]], late: [[13, 0, "L"], unmark(12, 13, "b", "none")],
      last: [mark(5, 7, "b", "after"), [5, 1, ""]], fresh: [[1, 1, ""], [1, 0, "F"], mark(8, 10, "b", "none")],
    }),
    // null, false, the empty string and the word null, over each other.
    vector("values", start("abcd"), {
      left: [[mark(0, 1, "v", "none", null), mark(0, 2, "v", "after", false), mark(2, 3, "v", "both", ""), mark(3, 4, "v", "before", "null")]],
      right: [[mark(1, 4, "v", "none"), [4, 0, "C"]]],
      next: [unmark(1, 3, "v", "before"), [3, 0, "N"]], late: [mark(0, 2, "v", "after", false), mark(0, 1, "v", "none", "")],
      last: [[1, 2, "k"], mark(1, 2, "v", "none", false)], fresh: [unmark(0, 5, "v", "none"), [0, 0, "F"]],
    }),

    // Sixteen edits in every live group. Those without effect count too.
    vector("sixteen", start("0123456789"), {
      left: [[...times(8, i => [2 * i + 1, 0, "abcdefgh"[i]]), ...times(8, i => mark(2 * i + 1, 2 * i + 2, "m", "none"))]],
      right: [[...times(15, i => i % 2 ? [i % 11, 0, ""] : mark(i % 11, i % 11, "m", "none")), [5, 0, "R"]]],
      next: times(16, i => i % 2 ? unmark(0, 2, "m", "none") : mark(0, 2, "m", "none")),
      late: times(16, i => i < 8 ? [11 + i, 0, "x"] : i % 2 ? unmark(0, 1, "m", "none") : mark(0, 1, "m", "none")),
      last: [...times(15, () => none), [19, 8, ""]],
      fresh: times(16, i => i < 8 ? [18 - i, 1, ""] : mark(i - 8, i - 7, "k", flags[i % 4])),
    }),
    // One change in the base made by 20 edits. It is long enough to arrive compressed.
    vector("long-input", start("abcdefghij", [...times(10, i => mark(i, i + 1, "m", "none", i % 2 ? "red" : "blue")),
      ...times(8, i => [9 - i, 1, ""]), [2, 0, "Z"], mark(0, 1, "m", "both")]), {
      left: [[[2, 1, ""], [2, 0, "L"]]], right: [[[1, 0, "R"], unmark(0, 3, "m", "none")]],
      next: [mark(2, 4, "m", "after", "g"), [4, 0, "N"]], late: [[0, 1, ""], [2, 1, ""]],
      last: [[1, 1, ""], mark(0, 2, "m", "before", "y")], fresh: [[3, 0, "F"], [0, 1, ""]],
    }),
    // Two marks over 225 letters take 131400 of the 131072 bytes allowed for a
    // report, and 130816 once the last letter is gone. Nobody can see the text in
    // between, so only the finished change counts. bc, whose own text has less
    // bold, would still find 131108 in the middle of this group when it arrives.
    vector("hidden-budget", start("x".repeat(225)), {
      left: [[mark(0, 225, "bold", "none", long), mark(0, 225, "link", "none", long), [224, 1, ""]]],
      right: [[[225, 0, "C"], unmark(0, 1, "bold", "none")]],
      next: [[224, 1, ""], [224, 0, "N"]], late: [mark(225, 226, "bold", "none"), [225, 1, ""]],
      last: [[0, 100, ""], mark(0, 1, "i", "both")], fresh: [[124, 0, "F"], [0, 1, ""]],
    }),

    vector("astral", start("\u{1f4a1}a\u{1f388}c"), {
      left: [[[0, 0, "\u{1d11e}"], mark(1, 2, "b", "after"), [2, 0, "\u{1f680}"], mark(4, 5, "l", "none", "u")]],
      right: [[[2, 1, "\u{1d122}"], mark(2, 3, "b", "before")]],
      next: [[2, 1, ""], [2, 0, "e\u0301"]], late: [[1, 0, "L"], mark(0, 2, "l", "none", "u")],
      last: [[3, 1, ""], unmark(0, 3, "l", "before")], fresh: [[5, 1, "\u{1f388}"], [0, 1, ""]],
    }),
    // Edits inside graphemes: between a letter and its accent, and at a joiner.
    vector("graphemes", start("e\u0301\u{1f469}\u200d\u{1f4bb}"), {
      left: [[mark(0, 1, "b", "none"), [1, 1, "\u0300"], mark(3, 4, "l", "both", "u")]],
      right: [[mark(1, 2, "b", "both", "\u0301"), [5, 0, "\u{1f3fd}"]]],
      next: [[2, 3, ""], [1, 0, "\u00e9"]], late: [[3, 1, "\u200d"], unmark(0, 2, "b", "none")],
      last: [mark(0, 2, "b", "after"), [2, 1, ""]], fresh: [[2, 1, ""], [3, 0, "\u{1f4bb}"]],
    }),
    // Canonically equal names and values from one author in one change. Keep this
    // the only vector with two such names: a binding that returns marks in a
    // dictionary may keep just one of them. That is a loss to report, so do not
    // normalize the names or leave the case out.
    vector("equivalent-names", start("1xy2"), {
      left: [[mark(1, 3, "\u00e9", "none", "\u00e9"), mark(1, 3, "e\u0301", "none", "e\u0301")]], right: [[[3, 0, "A"], [1, 0, "B"]]],
      next: [unmark(2, 3, "\u00e9", "none"), [3, 0, "\u00e9"]], late: [mark(1, 2, "\u00e9", "after", "e\u0301"), [2, 0, "e\u0301"]],
      last: [unmark(0, 9, "e\u0301", "both"), [2, 2, "\u00e9"]], fresh: [mark(3, 4, "e\u0301", "none", "\u00e9"), [7, 1, ""]],
    }),

    // The three slots after x have counters 8 to 10, and two of them belong to bc.
    vector("counter-9-10", start("1234x5"), {
      left: [[[6, 0, "."], mark(4, 5, "l", "none", "u")]], right: [[mark(4, 5, "b", "after"), [5, 0, "C"]]],
      next: [[6, 0, "N"], [4, 1, ""]], late: [[6, 0, "L"], mark(6, 7, "l", "before")],
      last: [[0, 4, ""], unmark(0, 2, "b", "both")], fresh: [[2, 0, "F"], [3, 1, ""]],
    }),
    // bb is a prefix of bb00 and sorts before it.
    vector("actor-prefix", start("1xy2"), {
      leftActor: "bb00", rightActor: "bb",
      left: [[mark(1, 3, "c", "none", "r"), [3, 0, "A"]]], right: [[mark(1, 3, "c", "none", "b"), [3, 0, "C"]]],
      next: [[1, 0, "N"], unmark(4, 5, "c", "both"), mark(0, 2, "k", "none")], late: [unmark(2, 3, "c", "before"), [2, 0, "L"]],
      last: [mark(3, 6, "c", "after", "g"), [6, 0, "k"]], fresh: [[3, 2, ""], [3, 0, "F"]],
    }),
    sized(256, 117), sized(257, 118),
    seeded(seed),
  ]
}
