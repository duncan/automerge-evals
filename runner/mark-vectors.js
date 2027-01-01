// Small histories of one root text with marks, each made to be read at every
// prefix. Build them with the model; the expected readings are worked by hand
// in tests/mark-vectors.test.js.
//
// aa creates the text and makes the prefix edits. From that base alone bb
// authors left and bc right. bb receives right and authors next, while bc
// authors late before seeing left or next. bc receives both and authors last.
// leftActor and rightActor replace bb and bc. Every index counts Unicode
// scalars in its author's view at that point. Edits without effect make no
// change. Some vectors come in pairs that look alike before the branches join.
import { createHash } from "node:crypto"
import { markCut, markEdit } from "./mark-model.js"

const flags = ["before", "after", "both", "none"]
const tagged = value => ({ [value === null ? "null" : typeof value === "string" ? "str" : "bool"]: value })
const splice = (at, count, insert) => key => ["splice", [key], at, count, insert]
const type = (at, insert) => splice(at, 0, insert)
const cut = (at, count) => splice(at, count, "")
const mark = (start, end, name, value, expand) => key => ["mark", [key], start, end, name, tagged(value), expand]
const unmark = (start, end, name, expand) => key => ["unmark", [key], start, end, name, expand]
const bold = (start, end, expand) => mark(start, end, "bold", true, expand)
const link = (start, end, expand) => mark(start, end, "link", "u", expand)
const color = (start, end, value, expand = "none") => mark(start, end, "color", value, expand)

const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]

function vector(id, initial, edits = {}) {
  const { key = "t", leftActor = "bb", rightActor = "bc" } = edits
  const by = (history, actor, part) => (edits[part] ?? []).reduce((h, edit) => markEdit(h, actor, edit(key)), history)
  const base = by(markEdit([], "aa", ["put", [key], { text: initial }]), "aa", "prefix")
  const left = by(base, leftActor, "left"), right = by(base, rightActor, "right")
  const next = by(join(left, right), leftActor, "next"), late = by(right, rightActor, "late")
  return { id, history: by(join(next, late), rightActor, "last") }
}

// Marks that are typed against from both sides after everyone has seen them.
// The new text names the boundary that lets it in or keeps it out.
const typed = flag => vector(`typed-${flag}`, "[xy]", {
  prefix: [bold(1, 3, flag)], left: [type(1, "<"), type(4, ">")], right: [type(1, "("), type(4, ")")],
  next: [type(1, "{")], late: [type(5, "}")],
})

// automerge#1649: text typed at both edges before its author sees the mark. At
// the first [xy] the counters tie, so the actors decide. At the second, two more
// scalars at the end have given the lesser actor the greater counters. A reader
// orders by operation ID whatever the flag, which only guides later authors.
const edges = (flag, greater) => vector(`edge-${flag}-${greater ? "greater" : "lesser"}`, "[xy][xy]", {
  rightActor: greater ? "ba" : "bc",
  left: [bold(1, 3, flag), ...greater ? [] : [type(8, "--")], bold(5, 7, flag)],
  right: [type(1, "<"), type(4, ">"), ...greater ? [type(10, "--")] : [], type(7, "<"), type(10, ">")],
})

// One mark ends where another begins. Typing the dot first instead of last
// gives the beginning the greater ID and so the earlier place. Someone who
// sees both marks then types at each of these gaps.
const meeting = (id, [end, begin], [end2, begin2], first) => vector(`meet-${id}-${first}-first`, "|ab|cd|", {
  left: [mark(1, 2, "em", true, end), mark(4, 5, "em", true, end2)],
  right: first === "end"
    ? [mark(2, 3, "code", true, begin), mark(5, 6, "code", true, begin2), type(7, "...")]
    : [type(7, "..."), mark(2, 3, "code", true, begin), mark(5, 6, "code", true, begin2)],
  next: [type(5, "+"), type(2, "-")],
})

// Two marks on one range that disagree about both edges, in either order.
const stacked = greater => vector(`stacked-${greater ? "greater" : "lesser"}`, "[x][y]", {
  rightActor: greater ? "ba" : "bc",
  left: [mark(1, 2, "em", true, "both"), mark(4, 5, "em", true, "before")],
  right: [mark(1, 2, "code", true, "none"), mark(4, 5, "code", true, "after")],
  next: [type(5, ">"), type(4, "<"), type(2, ")"), type(1, "(")],
})

// automerge#1650: the only bold scalar is deleted, and then someone types in its
// place. The end of a link there, which does not expand, draws the new text into
// the bold range. Either way the question mark by someone who still saw that
// scalar arrives inside.
const expired = (id, ...marks) => vector(`expired-${id}`, "[q]", {
  prefix: [bold(1, 2, "after"), ...marks], left: [cut(1, 1), type(1, "i")], right: [type(2, "?")], next: [type(3, "!")],
})

// The winning value covers part of the range. A greater counter beats the
// greater actor, and where the winner ends the other value shows again.
const overlap = (id, edits) => vector(`overlap-${id}`, "abcdef", {
  left: [color(0, 4, "red")], right: [color(2, 6, "blue")],
  next: [type(3, "-")], late: [cut(3, 1)], ...edits,
})

// The same for a mark and its removal.
const removal = greater => vector(`unmark-${greater ? "greater" : "lesser"}`, "abcdef", {
  prefix: [bold(0, 3, "after")], rightActor: greater ? "ba" : "bc",
  left: [unmark(1, 5, "bold", "both")], right: [bold(2, 6, "both")], next: [type(5, "+"), type(1, "-")],
})

// Replace one of two equal scalars with itself while someone marks the first.
const replaced = index => vector(`replaced-${index}`, "xx", {
  rightActor: "ba", left: [splice(index, 1, "x")], right: [bold(0, 1, "none")], next: [type(1, "-")],
})

function seeded(seed) {
  const hs = createHash("sha512").update(`marks-v1:${seed}`).digest()
  const key = `\ufeff~${hs.toString("hex").slice(-8)}`
  const scalars = ["x", "x", "e", "\u0301", "\u00e9", "\u200d", "\ufffc", "\u{1f4a1}"]
  // No two of these names are canonically equal. Another vector has that case.
  const names = ["em", "Em", "e\u0301m"], values = [true, false, "", "true", "\u{1f4a1}", null]
  let at = 0
  const take = n => hs[at++] % n
  const some = n => Array.from({ length: take(n) + 1 }, () => scalars[take(8)]).join("")
  const length = history => Array.from(markCut(history).observation.state[key].text).length
  const edit = (history, actor, action) => {
    const size = length(history), start = take(size + 1)
    if (action === "type") return markEdit(history, actor, type(start, some(2))(key))
    const end = start + take(Math.min(size - start, 3) + 1)
    if (action === "cut") return markEdit(history, actor, cut(start, end - start)(key))
    return markEdit(history, actor, mark(start, end, names[take(3)], values[take(6)], flags[take(4)])(key))
  }
  const by = (history, actor, ...actions) => actions.reduce((h, action) => edit(h, actor, action), history)
  const base = by(markEdit([], "aa", ["put", [key], { text: some(3) + some(3) }]), "aa", "mark")
  const left = by(base, "bb", "mark", "type"), right = by(base, "bc", "type", "mark")
  const next = by(join(left, right), "bb", "cut", "type"), late = by(right, "bc", "type")
  return { id: `seeded-${seed}`, history: by(join(next, late), "bc", "mark", "type") }
}

export function markVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  return [
    ...flags.map(typed),
    ...flags.flatMap(flag => [edges(flag, false), edges(flag, true)]),
    // Both or neither of the two marks would take the text, then only one.
    ...["end", "begin"].flatMap(first => [
      meeting("alike", ["after", "before"], ["none", "none"], first),
      meeting("unlike", ["after", "none"], ["none", "before"], first),
    ]),
    stacked(false), stacked(true),

    expired("bold"), expired("linked", link(1, 2, "none")),
    // Each of four marks loses its only scalar before text is typed there.
    vector("expired-flags", "1q2q3q4q5", {
      prefix: flags.map((flag, i) => mark(2 * i + 1, 2 * i + 2, flag, true, flag)),
      left: [3, 2, 1, 0].map(i => splice(2 * i + 1, 1, "")), next: [4, 3, 2, 1].map(i => type(i, "-")), right: [type(6, "?")],
    }),
    // The run and its later end keep a mark alive after all it covered is gone.
    vector("hidden-children", "[abc]", {
      left: [bold(1, 4, "none"), cut(1, 3)], right: [type(2, "x"), type(3, "y")],
      next: [type(1, "("), type(4, ")")], late: [splice(3, 1, "z")], last: [cut(0, 1)],
    }),
    // Text that names a beginning or an end as its anchor, after everything else
    // in the mark is gone.
    vector("boundary-children", "[xy]", {
      prefix: [bold(1, 3, "before")], left: [cut(1, 2)], right: [type(1, "<"), type(4, ">")],
      next: [type(1, "-")], late: [type(2, "("), type(6, ")")], last: [cut(0, 1)],
    }),
    // A mark that begins at the end of another, and a third that begins there too.
    vector("marks-on-marks", "[xy]", {
      prefix: [mark(1, 2, "a", true, "none"), mark(2, 3, "b", true, "before"), mark(2, 3, "c", true, "none")],
      left: [type(2, "-")], right: [mark(2, 3, "d", true, "both"), type(2, "+")], next: [cut(1, 1), type(1, "!")], late: [type(2, "?")],
    }),
    vector("delayed-run", "[xy]", {
      leftActor: "02", rightActor: "0100", left: [bold(1, 3, "both")], right: [type(1, "he"), type(5, "wo")],
      next: [type(1, "{")], late: [type(3, "llo"), type(10, "rld")],
    }),

    overlap("lesser", {}),
    overlap("greater", { rightActor: "ba" }),
    // Text first gives the lesser actor the greater counter.
    overlap("counter", { left: [type(0, "+"), color(1, 5, "red")] }),
    vector("nested", "abcdefg", {
      prefix: [color(0, 7, "red"), color(1, 6, "blue"), unmark(2, 5, "color", "none"), color(3, 4, "red")],
      left: [cut(3, 1), type(3, "-")], right: [cut(0, 2)], next: [type(1, "+")], late: [color(0, 1, "blue")],
    }),
    removal(false), removal(true),
    // Equal neighbors read as one range, though a middle one of another value
    // has lost its only scalar.
    vector("neighbors", "abcdef", {
      prefix: [color(0, 2, "red"), color(2, 3, "blue"), color(3, 5, "red")],
      left: [cut(2, 1)], right: [color(1, 4, "red")], next: [color(4, 5, "red")],
    }),
    vector("delete-across", "abcdef", {
      prefix: [bold(1, 3, "after"), link(3, 5, "before")], left: [cut(2, 2)], right: [cut(0, 2), cut(3, 1)],
      next: [type(0, "B")], late: [type(1, "L")], last: [splice(1, 1, "D")],
    }),

    // A false or empty value is still a mark, and null alone is not.
    vector("values", "abcdefg", {
      prefix: [true, false, "", "false", "null", "0", null].map((value, i) => mark(i, i + 1, "v", value, "none")),
      left: [mark(0, 2, "v", false, "none")], right: [mark(2, 4, "v", "", "none")], next: [unmark(1, 3, "w", "both")],
    }),
    // Removing a mark is marking with null: both win over what came before.
    vector("nulls", "abcd", {
      prefix: [mark(0, 4, "v", false, "after"), mark(0, 4, "w", "", "after")],
      left: [mark(0, 2, "v", null, "none"), unmark(0, 2, "w", "none")], right: [unmark(1, 3, "v", "none"), mark(1, 3, "w", null, "none")],
      next: [mark(1, 2, "v", "", "none")], last: [type(4, "e")],
    }),
    vector("names", "abcdefg", {
      prefix: ["bold", "Bold", "bold ", "\ufeffbold", " ", "~1/~0", "constructor"].map((name, i) => mark(i, 7, name, true, "none")),
      left: [unmark(0, 7, "BOLD", "none"), unmark(3, 5, "bold", "none")], right: [unmark(2, 6, " ", "none"), unmark(0, 2, "Bold", "none")],
    }),
    // UTF-8 puts the first of these names before the second and UTF-16 after it.
    // The third name and value take 256 bytes each.
    vector("name-bytes", "abc", {
      prefix: [mark(0, 2, "\uffff", "\u{1f4a1}", "none"), mark(0, 2, "\u{10000}", "\uffff", "none")],
      left: [mark(1, 3, "\u{1f4a1}".repeat(64), "\u00e9".repeat(128), "after")], right: [cut(1, 1)], next: [type(2, "d")],
    }),
    // Canonically equal names and values. Keep this the only vector with two
    // such names: a binding may keep just one of them in a dictionary.
    vector("equivalent-names", "abcd", {
      left: [mark(0, 3, "\u00e9", "\u00e9", "none")], right: [mark(1, 4, "e\u0301", "e\u0301", "none")],
      next: [unmark(2, 4, "\u00e9", "none")],
    }),

    // Marks may begin and end inside one grapheme.
    vector("graphemes", "\u{1f469}\u200d\u{1f4bb}e\u0301\u{1f1ec}\u{1f1e7}", {
      prefix: [bold(1, 2, "none"), link(4, 6, "none")], left: [cut(1, 1), type(1, "\u200d")],
      right: [type(6, "\u{1f1eb}"), color(0, 1, "\u{1f469}")], next: [type(4, "\u0301")], late: [splice(4, 1, "\u0300")],
    }),
    // The accent lands outside the mark in spite of its letter.
    vector("accent-at-end", "e\u00e9\ufffc\u{1f4a1}", {
      prefix: [bold(0, 1, "none"), link(1, 2, "after")], left: [type(1, "\u0301"), type(3, "\u0301")],
      right: [splice(3, 1, "\u{1f4a1}"), color(2, 4, "\u0301", "both")], next: [cut(0, 1)], last: [type(5, "\ufe0f")],
    }),
    replaced(0), replaced(1),

    // Every repetition is another change with its own edges.
    vector("repeated", "[x]", {
      prefix: [bold(1, 2, "after"), bold(1, 2, "after"), bold(1, 2, "none")],
      left: [type(2, ">"), bold(1, 2, "none")], right: [bold(1, 2, "after"), type(2, ")")], next: [unmark(1, 2, "bold", "none")],
      late: [type(1, "(")],
    }),
    // A mark on no text never shows, and one without an expanding edge is no change.
    vector("empty-ranges", "[]", {
      left: flags.map(flag => mark(1, 1, flag, true, flag)), right: [type(1, "x"), bold(1, 1, "both"), type(1, "y")],
      next: [type(1, "a")], late: [unmark(2, 2, "bold", "after")], last: [type(4, "z")],
    }),
    vector("empty-text", "", {
      prefix: [bold(0, 0, "both")], left: [type(0, "a")], right: [link(0, 0, "before"), type(0, "b")],
      next: [bold(0, 2, "none")], late: [cut(0, 1)], last: [type(1, "c")],
    }),

    // The mark has counter 10 or 9 and the text typed there has the other.
    vector("counter-9-10", "[bcdef]", { left: [type(7, "."), bold(1, 3, "none")], right: [type(1, "<"), type(4, ">")] }),
    vector("counter-10-9", "[bcdef]", { left: [bold(1, 3, "none")], right: [type(7, "."), type(1, "<"), type(4, ">")], rightActor: "ba" }),
    // bb is a prefix of bb00 and sorts before it.
    vector("actor-prefix", "[xy]", {
      leftActor: "bb00", rightActor: "bb", left: [color(1, 3, "red")], right: [type(1, "<"), color(3, 5, "blue"), type(4, ">")],
    }),
    seeded(seed),
  ]
}
