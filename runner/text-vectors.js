// Small histories of one root text, one splice per change. Data only: the
// expected texts are in tests/text-vectors.test.js and the model is elsewhere.
//
// aa creates the text with its initial contents, then makes each prefix edit.
// From that base alone bb authors left and bc right. bb receives right and
// authors next, while bc authors late before seeing left or next. bc receives
// both and authors last. bb receives late and last. Finally a fresh replica
// that resumes bb imports everything and authors fresh. leftActor and
// rightActor replace bb and bc. Every index counts Unicode scalars in its
// author's view at that point. An empty splice writes nothing; replacing a letter with itself writes a change.
import { createHash } from "node:crypto"

// Write each edit as [index, deleted, inserted].
function vector(id, { key = "t", initial, prefix = [], left, right, next, late, last, fresh, ...actors }) {
  const splice = edit => ["splice", [key], ...edit]
  return {
    id, key, initial, prefix: prefix.map(splice), left: left.map(splice), right: right.map(splice),
    next: splice(next), late: splice(late), last: splice(last), fresh: splice(fresh), ...actors,
  }
}

// Replace one of two equal scalars with itself. The text looks the same for
// either index, and only the concurrent edit tells which one was replaced.
const equal = (id, letter, index, right, edits) =>
  vector(`equal-${id}-${index}`, { initial: letter + letter, left: [[index, 1, letter]], right: [right], ...edits })

// The second local insertion takes the next operation counter, one more than
// the concurrent insertion at the same gap by the greater actor.
const crossing = (counter, initial) => vector(`counter-${counter}-${counter + 1}`, {
  initial, left: [[initial.length, 0, "."], [3, 0, "L"]], right: [[3, 0, "R"]],
  next: [4, 1, "r"], late: [4, 0, "S"], last: [4, 2, ""], fresh: [3, 1, ""],
})

// Two changes of exactly this many canonical bytes: the one that creates the
// text and a paste. Pinned writers that compress do so above 256 bytes.
const letters = n => "abcdefghijklmnopqrstuvwxyz".repeat(Math.ceil(n / 26)).slice(0, n)
function sized(bytes) {
  const n = bytes - 86, paste = letters(bytes - 103).toUpperCase()
  return vector(`size-${bytes}`, {
    initial: letters(n), left: [[n, 0, paste]], right: [[n, 0, "1"]],
    next: [n, 3, "2"], late: [n + 1, 0, "3"], last: [n - 2, 4, ""], fresh: [n - 2, 0, "4"],
  })
}

function seeded(seed) {
  const hs = createHash("sha256").update(`texts-v1:${seed}`).digest()
  const scalars = ["x", "x", "e", "\u0301", "\u00e9", "\u200d", "\ufffc", "\u{1f4a1}"]
  // Take one to three scalars from a byte pair.
  const some = i => Array.from({ length: hs[i] % 3 + 1 }, (_, j) => scalars[(hs[i + 1] >> j) % 8]).join("")
  const count = text => Array.from(text).length
  const initial = Array.from(hs.subarray(0, 8), b => scalars[b % 8]).join("")
  const gap = hs[8] % 7, deleted = hs[9] % 3
  const left = some(10), right = some(12), next = some(14), late = some(16), after = gap + count(right)
  // Both branches insert at one gap, then next and late meet at another.
  // The left branch also deletes, so either of those two can be the newer.
  const length = 9 + count(left) + count(right) + count(next) + count(late) - deleted
  return vector(`seeded-${seed}`, {
    // The BOM and tilde are part of the key. A slash would test another bug.
    key: `\ufeff~${hs.toString("hex").slice(-8)}`, initial, prefix: [[8, 0, "[]"]],
    left: [[gap, deleted, left]], right: [[gap, 0, right]], next: [after, 1, next], late: [after, 0, late],
    last: [hs[18] % (length - 1), 2, ""], fresh: [hs[19] % (length - 2), 1, some(20)],
  })
}

export function textVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  return [
    vector("forward-runs", { initial: "[]", left: [[1, 0, "cat"]], right: [[1, 0, "dog"]],
      next: [4, 1, "C"], late: [4, 0, "s"], last: [5, 1, "k"], fresh: [4, 2, ""] }),
    vector("backward-runs", { initial: "[]", left: [[1, 0, "t"], [1, 0, "a"], [1, 0, "c"]], right: [[1, 0, "g"], [1, 0, "o"], [1, 0, "d"]],
      next: [3, 1, "O"], late: [1, 1, "D"], last: [2, 3, ""], fresh: [2, 0, "i"] }),
    vector("published-run", { leftActor: "02", rightActor: "0100", initial: "[]", left: [[2, 0, "."]], right: [[1, 0, "he"]],
      next: [3, 0, "!!"], late: [3, 0, "llo"], last: [5, 0, " "], fresh: [3, 3, ""] }),

    vector("replace-words", { initial: "[old]", left: [[1, 3, "cat"]], right: [[1, 3, "dog"]],
      next: [1, 6, "old"], late: [4, 0, "s"], last: [4, 1, "er"], fresh: [0, 7, ""] }),
    vector("replace-same", { initial: "[x]", left: [[1, 1, "x"]], right: [[1, 1, "x"]],
      next: [1, 1, ""], late: [2, 0, "!"], last: [1, 1, "x"], fresh: [2, 1, "x"] }),
    vector("typed-inside", { initial: "[old]", left: [[1, 3, "new"]], right: [[5, 0, "?"], [2, 0, "!"]],
      next: [4, 0, "s"], late: [1, 1, ""], last: [5, 1, ""], fresh: [5, 2, ""] }),
    // Compare the next two histories: same branch texts, different insertion IDs.
    vector("replaced", { initial: "[x]", left: [[1, 1, "A"]], right: [[1, 0, "B"]],
      next: [2, 0, "-"], late: [2, 1, ""], last: [3, 1, "C"], fresh: [1, 1, ""] }),
    vector("deleted-then-typed", { initial: "[x]", left: [[1, 1, ""], [1, 0, "A"]], right: [[1, 0, "B"]],
      next: [2, 0, "-"], late: [1, 1, "C"], last: [3, 1, "+"], fresh: [1, 2, ""] }),

    equal("delete", "x", 0, [0, 1, ""], { next: [0, 1, "?"], late: [0, 0, "!"], last: [2, 1, ""], fresh: [1, 1, ""] }),
    equal("delete", "x", 1, [0, 1, ""], { next: [0, 1, "?"], late: [0, 0, "!"], last: [1, 0, "x"], fresh: [1, 2, "x"] }),
    equal("greater", "\u{1f4a1}", 0, [1, 0, "!"], { next: [1, 1, "?"], late: [2, 1, ""], last: [0, 1, ""], fresh: [1, 0, "y"] }),
    equal("greater", "\u{1f4a1}", 1, [1, 0, "!"], { next: [1, 1, "?"], late: [2, 1, ""], last: [0, 1, ""], fresh: [2, 0, "y"] }),
    equal("lesser", "\u0301", 0, [1, 0, "!"], { rightActor: "ba", next: [1, 1, "?"], late: [2, 1, ""], last: [0, 1, ""], fresh: [1, 0, "y"] }),
    equal("lesser", "\u0301", 1, [1, 0, "!"], { rightActor: "ba", next: [1, 1, "?"], late: [2, 1, ""], last: [1, 1, ""], fresh: [2, 0, "y"] }),

    vector("hidden-anchor", { initial: "[x]", left: [[1, 1, ""], [1, 0, "A"]], right: [[3, 0, "."], [2, 0, "!"]],
      next: [2, 0, "?"], late: [1, 1, ""], last: [3, 1, "H"], fresh: [1, 2, ""] }),
    // late follows a scalar that left deleted, in a text that is then empty.
    vector("emptied", { initial: "ab", left: [[0, 2, ""]], right: [[1, 0, "z"], [1, 1, ""]],
      next: [0, 0, "N"], late: [2, 0, "!"], last: [1, 0, "-"], fresh: [0, 3, ""] }),
    vector("typed-and-erased", { initial: "[]", left: [[1, 0, "no"], [1, 2, ""], [1, 0, "A"]], right: [[1, 0, "B"]],
      next: [2, 0, "?"], late: [1, 0, "C"], last: [1, 3, ""], fresh: [1, 1, ""] }),
    vector("overlapping-deletes", { initial: "abcdefgh", left: [[1, 4, ""]], right: [[3, 4, ""]],
      next: [1, 0, "N"], late: [3, 0, "L"], last: [2, 1, ""], fresh: [1, 1, "bcdefg"] }),

    crossing(9, "abcdefg"),
    crossing(63, "abc" + "-".repeat(57) + "z"),

    vector("astral", { initial: "a\u{1f4a1}b\u{1f4a1}c", left: [[2, 1, "\u6f22"]], right: [[4, 0, "\u{1d11e}"]],
      next: [3, 2, "\u{1d11e}"], late: [5, 1, ""], last: [1, 1, "\u{1f4a1}"], fresh: [4, 0, "c"] }),
    // Canonically equal spellings are different edits. bb is a prefix of bb00.
    vector("spellings", { leftActor: "bb00", rightActor: "bb", key: "e\u0301", initial: "e\u0301\u00e9",
      left: [[2, 1, "e\u0301"]], right: [[2, 1, "\u00e9"]],
      next: [3, 1, ""], late: [1, 1, ""], last: [1, 1, "\u00e9"], fresh: [0, 1, "e\u0301"] }),
    // A joiner makes one emoji of two, and a regional indicator shifts a flag.
    vector("joiners", { initial: "\u{1f469}\u{1f4bb}\u{1f1ec}\u{1f1e7}", left: [[1, 0, "\u200d"]], right: [[2, 0, "\u{1f1eb}"]],
      next: [2, 1, ""], late: [1, 0, "x"], last: [4, 1, ""], fresh: [1, 1, ""] }),
    // U+FFFC is ordinary text here, not a block marker.
    vector("exact-scalars", { initial: "\ufeff\0\ufffc\r\n", left: [[4, 0, "\ufffc"]], right: [[1, 1, "\0"]],
      next: [0, 1, ""], late: [2, 0, "\ufeff"], last: [5, 1, ""], fresh: [0, 0, "\ufeff"] }),

    // next and last change nothing at two heads, and must not join them.
    vector("no-ops", { initial: "", left: [[0, 0, ""], [0, 0, "ab"]], right: [[0, 0, "cd"], [2, 0, ""]],
      next: [4, 0, ""], late: [0, 2, ""], last: [0, 0, ""], fresh: [2, 0, "!"] }),
    vector("both-ends", { initial: "ab", left: [[0, 0, "<"], [3, 0, "1"]], right: [[2, 0, ">"], [0, 0, "{"]],
      next: [6, 0, "E"], late: [4, 0, "F"], last: [0, 8, ""], fresh: [0, 0, "12345678"] }),
    vector("edited-base", { initial: "hello", prefix: [[5, 0, " world"], [0, 1, "J"], [1, 4, "ay"]],
      left: [[3, 1, ", "]], right: [[4, 5, "all"]],
      next: [5, 3, "us"], late: [7, 0, "!"], last: [3, 2, " "], fresh: [4, 2, "you"] }),

    sized(256),
    sized(257),
    seeded(seed),
  ]
}
