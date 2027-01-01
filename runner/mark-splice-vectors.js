// Small histories of one root text that already has marks, then one splice per
// change at their edges. Data only: the expected anchors and formatting are
// worked by hand in tests/mark-splice-vectors.test.js.
//
// The base has every mark. aa creates the text, and where a base has concurrent
// branches ab and ac write them, which can leave it with two heads. From that
// base alone bb authors left and bc right. bb receives right and authors next,
// while bc authors late before seeing left or next. bc receives both and authors
// last. bb receives late and last. Finally a fresh replica that resumes bb
// imports everything and authors fresh. leftActor and rightActor replace bb and
// bc. Every index counts Unicode scalars in its author's view at that point. An
// empty splice writes nothing.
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
// Two authors who do not see each other. With equal counters, ac has the greater
// IDs and so the earlier of two slots at one place.
const fork = (base, ab, ac) => join(by(base, "ab", ...ab), by(base, "ac", ...ac))

// Write each edit as [index, deleted, inserted].
function vector(id, base, { left, right, next, late, last, fresh, ...actors }) {
  const edit = args => on(base[0].ops[0].key, splice(...args))
  return { id, base, left: left.map(edit), right: right.map(edit), next: edit(next), late: edit(late), last: edit(last), fresh: edit(fresh), ...actors }
}

// Both authors type at both edges of a mark. The texts are the same for all four
// settings, and only the formatting and the recorded anchors differ.
const typed = flag => vector(`typed-${flag}`, start("1xy2", mark(1, 3, "b", flag)), {
  left: [[3, 0, "A"], [1, 0, "B"]], right: [[1, 0, "C"], [4, 0, "D"]],
  next: [5, 0, "N"], late: [2, 0, "L"], last: [5, 1, "Z"], fresh: [6, 1, "F"],
})

// Concurrent marks on one letter that disagree about an edge. Which of the two
// ends comes first decides whether new text becomes bold. The link keeps it out
// in either case.
const ends = (id, ab, ac) => vector(`ends-${id}-first`, fork(start("ax"), [ab], [ac]), {
  left: [[1, 0, "A"]], right: [[1, 0, "C"], [0, 0, "D"]],
  next: [1, 1, "N"], late: [2, 1, "L"], last: [1, 3, ""], fresh: [1, 0, "F"],
})
const bold = mark(0, 1, "b", "after"), link = mark(0, 1, "l", "none", "u")

// The same at the beginning: a mark that does not expand takes the text too if
// its beginning comes first.
const begins = (id, ab, ac) => vector(`begins-${id}-first`, fork(start("xa"), [ab], [ac]), {
  left: [[1, 0, "A"]], right: [[1, 0, "C"], [3, 0, "D"]],
  next: [3, 1, "N"], late: [1, 1, "L"], last: [1, 3, ""], fresh: [1, 0, "F"],
})
const early = mark(1, 2, "p", "before"), strict = mark(1, 2, "s", "none")

// Two marks cross over letters that are then deleted, except an X in the middle.
// Soon that one goes too, and both marks lie in a single gap.
const crossed = (id, ...marks) => vector(`crossed-${id}`, start("1abc2", ...marks, splice(2, 0, "X"), splice(1, 1, ""), splice(2, 2, "")), {
  left: [[1, 0, "A"]], right: [[2, 0, "C"]], next: [1, 2, ""], late: [1, 1, "L"], last: [1, 2, ""], fresh: [1, 0, "F"],
})

// One mark ends where another begins, with each pair of settings that matters
// there. Typing the dot first instead of last gives each beginning the greater
// ID and so the earlier place, which changes three of the four.
function meeting(first) {
  const ending = ["after", "after", "none", "none"].map((flag, i) => mark(3 * i, 3 * i + 1, "e", flag))
  const beginning = ["none", "before", "none", "before"].map((flag, i) => mark(3 * i + 1, 3 * i + 2, "k", flag))
  const dot = splice(12, 0, ".")
  return vector(`meet-${first}-first`, fork(start("ab1cd2ef3gh4"), ending, first === "end" ? [...beginning, dot] : [dot, ...beginning]), {
    left: [[1, 0, "A"], [5, 0, "B"], [9, 0, "C"], [13, 0, "D"]], right: [[10, 1, "E"], [4, 1, "G"]],
    next: [8, 2, "N"], late: [3, 2, "L"], last: [5, 3, "Z"], fresh: [6, 0, "F"],
  })
}

// The base has text typed at both edges of a mark before its author saw it. That
// text is part of the mark, or not, whatever the setting, which still guides
// what is typed next to it. See automerge#1649.
const beside = flag => vector(`beside-${flag}`, fork(start("1xy2"), [mark(1, 3, "b", flag)], [splice(1, 0, "P"), splice(4, 0, "Q")]), {
  left: [[2, 0, "A"], [5, 0, "B"]], right: [[5, 0, "C"], [1, 0, "D"]],
  next: [6, 2, "N"], late: [2, 2, "L"], last: [4, 3, ""], fresh: [4, 0, "F"],
})

// Bold is removed from the end of its range. If the removal does not expand,
// what is typed after it is bold again.
const tail = flag => vector(`unmarked-tail-${flag}`, start("abcd1", mark(0, 4, "b", "after"), unmark(2, 4, "b", flag)), {
  left: [[4, 0, "A"]], right: [[2, 0, "C"], [0, 0, "D"]],
  next: [4, 2, "N"], late: [6, 0, "L"], last: [5, 2, "Z"], fresh: [6, 0, "F"],
})

// A live paste of n letters at the end of a mark, exactly this many canonical
// bytes. Pinned writers that compress do so above 256.
function paste(bytes, n, flag) {
  const text = "abcdefghijklmnopqrstuvwxyz".repeat(8).slice(0, n)
  return vector(`paste-${bytes}`, start("1X2", mark(1, 2, "b", flag)), {
    left: [[2, 0, text]], right: [[2, 0, "C"]], next: [2, 1, "N"], late: [3, 0, "L"], last: [4, n, ""], fresh: [4, 0, "F"],
  })
}

function seeded(seed) {
  const bytes = Buffer.concat(["a", "b"].map(part => createHash("sha512").update(`mark-splices-v1:${seed}:${part}`).digest()))
  const scalars = ["x", "x", "e", "\u0301", "\u00e9", "\u200d", "\ufffc", "\u{1f4a1}"]
  // No two of these names are canonically equal. Another vector has that case.
  const names = ["em", "em", "Em", "e\u0301m"], values = [true, true, false, "", "\u{1f4a1}", null]
  let at = 4
  const take = n => bytes[at++] % n
  const some = n => Array.from({ length: n }, () => scalars[take(8)]).join("")
  // The BOM and tilde are part of the key. A slash would test another bug.
  const key = `\ufeff~${bytes.toString("hex", 0, 4)}`
  const range = (history, most) => {
    const size = Array.from(markCut(history).observation.state[key].text).length, from = take(size + 1)
    return [from, take(Math.min(size - from, most) + 1)]
  }
  const marked = (history, actor) => {
    const [from, count] = range(history, 3)
    return by(history, actor, mark(from, from + count, names[take(4)], flags[take(4)], values[take(6)]))
  }
  const edits = {}
  const typed = (label, history, actor, times = 1) => {
    edits[label] = []
    for (let i = 0; i < times; i++) {
      const [from, count] = range(history, 2), edit = [from, count, some(take(3))]
      edits[label].push(edit)
      history = by(history, actor, splice(...edit))
    }
    return history
  }
  const marks = (history, actor, n) => Array.from({ length: n }).reduce(past => marked(past, actor), history)
  const made = marks(markEdit([], "aa", ["put", [key], { text: some(6) }]), "aa", 2)
  const base = join(marks(made, "ab", 2), marks(by(made, "ac", splice(take(3), 2, some(1))), "ac", 2))
  const left = typed("left", base, "bb", 2), right = typed("right", base, "bc", 2)
  const next = typed("next", join(left, right), "bb"), late = typed("late", right, "bc")
  typed("fresh", typed("last", join(late, next), "bc"), "bb")
  const [next1, late1, last1, fresh1] = ["next", "late", "last", "fresh"].map(label => edits[label][0])
  return vector(`seeded-${seed}`, base, { left: edits.left, right: edits.right, next: next1, late: late1, last: last1, fresh: fresh1 })
}

export function markSpliceVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  const spaced = "1p2q3r4s5"
  return [
    ...flags.map(typed),
    // All four settings on the whole text. New text at either end joins exactly
    // the two that expand there.
    vector("whole-text", start("xy", ...flags.map(flag => mark(0, 2, flag, flag))), {
      left: [[0, 0, "A"], [3, 0, "B"]], right: [[0, 0, "C"], [3, 0, "D"]],
      next: [4, 0, "N"], late: [1, 1, "L"], last: [3, 1, "Z"], fresh: [4, 0, "F"],
    }),
    // Replace a marked letter. The new one has the mark only if it expands at the
    // beginning. late types after a letter that left deletes, and joins its mark.
    vector("replace-letters", start(spaced, ...flags.map((flag, i) => mark(2 * i + 1, 2 * i + 2, flag, flag))), {
      left: [[1, 1, "A"], [3, 1, "B"]], right: [[5, 1, "C"], [7, 1, "D"]],
      next: [2, 0, "N"], late: [4, 0, "L"], last: [8, 2, "Z"], fresh: [9, 0, "F"],
    }),

    ends("after", link, bold), ends("none", bold, link),
    begins("before", strict, early), begins("none", early, strict),
    meeting("end"), meeting("begin"),
    beside("none"), beside("both"),

    // Each mark has lost its only letter. Nobody can join it by typing there.
    vector("expired-flags", start(spaced, ...flags.map((flag, i) => mark(2 * i + 1, 2 * i + 2, flag, flag)), ...[7, 5, 3, 1].map(i => splice(i, 1, ""))), {
      left: [[1, 0, "A"], [3, 0, "B"], [5, 0, "C"], [7, 0, "D"]], right: [[4, 0, "E"], [3, 0, "G"], [2, 0, "H"], [1, 0, "I"]],
      next: [1, 2, "N"], late: [7, 1, "L"], last: [5, 3, "Z"], fresh: [6, 2, "F"],
    }),
    // automerge#1650: the end of the link lies inside the bold and draws text in.
    vector("expired-linked", start("1q2", mark(1, 2, "b", "after"), mark(1, 2, "l", "none", "u"), splice(1, 1, "")), {
      left: [[1, 0, "A"]], right: [[1, 0, "C"]], next: [3, 0, "N"], late: [0, 2, "L"], last: [1, 2, "Z"], fresh: [1, 1, "F"],
    }),
    crossed("out", mark(1, 3, "p", "before"), mark(2, 4, "s", "none")),
    crossed("in", mark(1, 3, "s", "none"), mark(2, 4, "p", "before")),
    // Passing over the first mark forgets that the second began, so its end stops.
    crossed("twice", mark(1, 3, "p", "before"), mark(2, 4, "q", "before")),
    // The inner mark is passed over, but the beginning of the outer one is not.
    vector("erased-inside", start("1abc2", mark(1, 4, "p", "before"), mark(2, 3, "r", "both"), splice(1, 2, "")), {
      left: [[1, 0, "A"]], right: [[1, 1, "C"]], next: [3, 0, "N"], late: [1, 1, ""], last: [1, 1, "Z"], fresh: [1, 2, "F"],
    }),
    // The first and last letters of two marks are gone. Deleted letters lie
    // between the visible text and each edge.
    vector("trimmed", start("1abc2def3", mark(1, 4, "none", "none"), mark(5, 8, "both", "both"), ...[7, 5, 3, 1].map(i => splice(i, 1, ""))), {
      left: [[1, 0, "A"], [3, 0, "B"], [5, 0, "C"], [7, 0, "D"]], right: [[4, 0, "E"], [3, 0, "G"], [2, 0, "H"], [1, 0, "I"]],
      next: [2, 2, "N"], late: [6, 1, "L"], last: [2, 5, "Z"], fresh: [3, 4, "F"],
    }),
    // Both ends of the mark follow letters that someone else deleted.
    vector("deleted-anchors", fork(start("0abc1"), [splice(3, 1, "Y"), splice(0, 1, "W")], [mark(1, 4, "b", "before")]), {
      left: [[1, 0, "A"], [5, 0, "B"]], right: [[4, 0, "C"], [1, 0, "D"]],
      next: [3, 3, "N"], late: [4, 1, "L"], last: [1, 4, ""], fresh: [1, 2, "F"],
    }),

    // Mark each letter twice. Only two marks that both refuse keep text out.
    vector("repeated", start("1a2b3c4d5", ...[["after", "none"], ["none", "after"], ["none", "none"], ["after", "after"]]
      .flatMap((pair, i) => pair.map(flag => mark(2 * i + 1, 2 * i + 2, "b", flag)))), {
      left: [[2, 0, "A"], [5, 0, "B"], [8, 0, "C"], [11, 0, "D"]], right: [[8, 0, "E"], [6, 0, "G"], [4, 0, "H"], [2, 0, "I"]],
      next: [1, 3, "N"], late: [4, 2, ""], last: [3, 1, "Z"], fresh: [5, 3, "F"],
    }),
    tail("none"), tail("after"),
    // Four letters of a bold text are not bold, one for each setting.
    vector("holes", start("1a2b3c4d5", mark(0, 9, "b", "none"), ...flags.map((flag, i) => unmark(2 * i + 1, 2 * i + 2, "b", flag))), {
      left: [[1, 0, "A"], [4, 0, "B"], [7, 0, "C"], [10, 0, "D"]], right: [[8, 0, "E"], [6, 0, "G"], [4, 0, "H"], [2, 0, "I"]],
      next: [1, 2, "N"], late: [10, 1, "L"], last: [8, 3, ""], fresh: [8, 0, "F"],
    }),
    // Three values of one name. The last mark begins before the second one ends.
    vector("nested-values", start("abcde", mark(0, 5, "c", "none", "r"), mark(1, 3, "c", "after", "b"), mark(3, 4, "c", "before", "")), {
      left: [[3, 0, "A"], [1, 0, "B"]], right: [[4, 0, "C"], [0, 0, "D"]],
      next: [3, 4, "N"], late: [3, 1, "L"], last: [4, 1, ""], fresh: [4, 0, "F"],
    }),
    // An unmark hides the bold completely, yet its end still attracts text.
    vector("hidden-mark", start("1xy2", mark(1, 3, "b", "none"), unmark(0, 4, "b", "both")), {
      left: [[3, 0, "A"], [1, 0, "B"]], right: [[0, 0, "C"], [4, 0, "D"]],
      next: [8, 0, "N"], late: [2, 2, "L"], last: [4, 1, "Z"], fresh: [0, 8, "F"],
    }),
    // false, the empty string and null. The last removes a mark that never was.
    vector("values", start("1a2b3c4", mark(1, 2, "v", "before", false), mark(3, 4, "v", "none", ""), mark(5, 6, "v", "both", null)), {
      left: [[1, 0, "A"], [4, 0, "B"], [7, 0, "C"]], right: [[6, 0, "D"], [4, 0, "E"], [2, 0, "G"]],
      next: [5, 2, "N"], late: [6, 3, "L"], last: [1, 2, "Z"], fresh: [7, 1, "F"],
    }),

    // Marks on no text. They take none later, and hide no other edge.
    vector("empty-ranges", start("12", ...["before", "after", "both"].map(flag => mark(1, 1, flag, flag)), mark(0, 1, "none", "none")), {
      left: [[1, 0, "A"]], right: [[1, 0, "C"], [2, 0, "D"]], next: [4, 0, "N"], late: [3, 0, "L"], last: [1, 5, ""], fresh: [1, 0, "F"],
    }),
    vector("empty-text", start("", mark(0, 0, "b", "both")), {
      left: [[0, 0, "A"]], right: [[0, 0, "C"], [0, 0, "D"]], next: [3, 0, "N"], late: [0, 2, ""], last: [0, 2, ""], fresh: [0, 0, "F"],
    }),
    // right writes no change at all. The base keeps its two heads there, and next
    // and last must not join any.
    vector("no-ops", fork(start("1x2"), [mark(1, 2, "b", "after")], [mark(1, 2, "l", "none", "u")]), {
      left: [[1, 0, ""], [2, 0, "A"]], right: [[0, 0, ""], [3, 0, ""]], next: [4, 0, ""], late: [1, 1, ""], last: [0, 0, ""], fresh: [1, 1, "F"],
    }),

    vector("astral", start("\u{1f4a1}a\u{1f388}c", mark(0, 1, "b", "after"), mark(2, 3, "l", "none", "u")), {
      left: [[1, 0, "\u{1d11e}"], [4, 0, "A"]], right: [[2, 1, "\u{1d122}"]],
      next: [4, 1, "\u{1f680}"], late: [0, 1, "L"], last: [1, 1, "e\u0301"], fresh: [3, 2, "F"],
    }),
    // The marks begin and end inside graphemes: on a letter without its accent
    // and on a joiner. right replaces the joiner with itself.
    vector("graphemes", start("e\u0301\u{1f469}\u200d\u{1f4bb}", mark(0, 1, "b", "none"), mark(3, 4, "l", "both", "u")), {
      left: [[1, 1, "\u0300"]], right: [[3, 1, "\u200d"]],
      next: [3, 0, "\u{1f3fd}"], late: [1, 1, "\u00e9"], last: [0, 2, "e\u0301"], fresh: [5, 1, ""],
    }),
    // Canonically equal names, values and replacements. Keep this the only vector
    // with two such names: a binding may keep just one of them in a dictionary.
    vector("equivalent-names", start("1x2", mark(1, 2, "\u00e9", "none", "\u00e9"), mark(1, 2, "e\u0301", "after", "e\u0301")), {
      left: [[2, 0, "A"]], right: [[2, 0, "\u00e9"], [2, 0, "e\u0301"]],
      next: [2, 2, "\u00e9"], late: [4, 1, "e\u0301"], last: [1, 1, "Z"], fresh: [2, 1, "F"],
    }),

    // The ends have counters 9 and 10, and the lesser actor has the greater.
    vector("counter-9-10", fork(start("1234x5"), [splice(6, 0, "."), mark(4, 5, "l", "none", "u")], [mark(4, 5, "b", "after")]), {
      left: [[5, 0, "A"]], right: [[5, 0, "C"]], next: [4, 3, "N"], late: [6, 0, "L"], last: [5, 1, "Z"], fresh: [4, 3, "F"],
    }),
    // bb is a prefix of bb00 and sorts before it.
    vector("actor-prefix", start("1x2", mark(1, 2, "b", "none")), {
      leftActor: "bb00", rightActor: "bb", left: [[2, 0, "A"], [1, 0, "B"]], right: [[2, 0, "C"], [1, 0, "D"]],
      next: [4, 1, "N"], late: [3, 1, "L"], last: [3, 1, "Z"], fresh: [4, 2, "F"],
    }),

    paste(256, 154, "after"), paste(257, 156, "none"),
    // The creation and the mark both take more than 256 bytes. The name and the
    // value have 256 each. next deletes all the text that the mark was made for.
    vector("long-base", start("x".repeat(180), mark(0, 180, "\u00e9".repeat(128), "after", "\u{1f4a1}".repeat(64))), {
      left: [[180, 0, "A"]], right: [[90, 1, "C"]], next: [0, 180, "N"], late: [180, 0, "L"], last: [1, 2, ""], fresh: [1, 0, "F"],
    }),
    seeded(seed),
  ]
}
