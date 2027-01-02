import assert from "node:assert/strict"
import test from "node:test"
import { groupEdit } from "../runner/text-group-model.js"
import { textCut, textEdit } from "../runner/text-model.js"

const splices = group => group.map(edit => ["splice", ["t"], ...edit])
const start = (text, actor = "aa") => textEdit([], actor, ["put", ["t"], { text }])
const by = (history, actor, ...groups) => groups.reduce((past, group) => groupEdit(past, actor, splices(group)), history)
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
const observe = history => textCut(history).observation
const read = history => observe(history).state.t.text
// "+x<2@aa" inserts x after 2@aa and "-2@aa" deletes it. IDs follow from the start.
const rows = ({ start, ops }) => [start, ...ops.map(op => op.action === "del" ? `-${op.elem}` : `+${op.value.str}<${op.elem}`)]

// Each change was also written by the public API of Rust 0.13.0
// (5d528e77734afda035495be74805fbf32004ee8f), JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381) and the Swift package over Rust at
// 8de0a598328a001f91c9506797c7f378b107e8b7 in
// https://github.com/duncan/automerge-swift, except that the Swift package only
// read the one with a counter gap. All three share Rust code.
test("exact rows and hashes of grouped edits", () => {
  for (const [creator, text, actor, group, shown, expected, hash, from] of [
    ["aa", "ab", "cc", [[1, 0, "z"]], "azb", [4, "+z<2@aa"], "ebc6d0c29961ca2a4cca0326b54cd09d05c2f9e84673b70301d4391a3048a6f3"],
    ["aa", "ab", "bb", [[1, 0, "y"]], "ayb", [4, "+y<2@aa"], "caeade363f6e7145d8f6674f24f932b3c9e5b32d611d228880f3ce87b8b41867"],
    ["aa", "ab", "bb", [[1, 0, "x"], [1, 1, "y"]], "ayb", [4, "+x<2@aa", "+y<2@aa", "-4@bb"],
      "2325edc3ff2809b390bdf0946d5bcc774aeab9646353b3cff3d4c6ecb5f66c49"],
    ["aa", "ab", "bb", [[1, 0, "x"], [1, 1, ""], [1, 0, "y"]], "ayb", [4, "+x<2@aa", "-4@bb", "+y<2@aa"],
      "809de00a3eded082374c0b18f20a4f5bedb365ae29ee170403d4e8567b890e86"],
    // Three groups that make one change.
    ...[[[0, 2, "x"]], [[0, 0, "x"], [1, 2, ""]], [[0, 1, "x"], [1, 1, ""]]].map(group =>
      ["aa", "ab", "bb", group, "x", [4, "+x<_head", "-2@aa", "-3@aa"], "f2796bfc2216c1f28e2fc70fd9d201a65d21202ebe7d3a9020daf9517f0535d9"]),
    // Two actors in one table, and a deletion across both authors' text.
    ["aa", "abcd", "bb", [[1, 0, "XY"], [2, 2, ""], [2, 0, "Z"]], "aXZcd", [6, "+X<2@aa", "+Y<6@bb", "-7@bb", "-3@aa", "+Z<6@bb"],
      "d2c9665fe53a604489dd0bf3798a7964709022e359e03d809ddaf36ab66dac74"],
    ["01", "[]", "aa", [[1, 0, "ab"], [1, 1, ""]], "[b]", [4, "+a<2@01", "+b<4@aa", "-4@aa"],
      "028516ed007a91f2fc1a2cd6b7c501d56807fe47b63de9b05b1f22164b7d9d32"],
    ["01", "[]", "aa", [[1, 0, "a"], [1, 1, ""], [1, 0, "b"]], "[b]", [4, "+a<2@01", "-4@aa", "+b<2@01"],
      "ce06dc473bda3b189ceafae6cd190a235a531450dc9fb9d96199803c14a00fc5"],
    // A writer that knows of a later counter elsewhere leaves a gap.
    ["aa", "abcd", "bb", [[1, 1, ""], [1, 0, "Q"]], "aQcd", [7, "-3@aa", "+Q<2@aa"],
      "40296c71b839e216c90ef401f04b7d7fff7ae9ed13a28822a3575041e527e772", 7],
  ]) {
    const base = start(text, creator), history = groupEdit(base, actor, splices(group), from), tx = history.at(-1)
    assert.equal(history.length, 2)
    assert.equal(read(history), shown)
    assert.deepEqual(rows(tx), expected)
    assert.deepEqual([tx.actor, tx.seq, tx.deps, tx.hash], [actor, 1, [base[0].hash], hash])
    assert.ok(tx.ops.filter(op => op.action === "del").every(op => op.pred.length === 1 && op.pred[0] === op.elem))
  }
  assert.equal(start("ab")[0].hash, "1a190725c9e01787574caaf60bf64d2dcea17d67eac3bb9aa2c9ca1318e3c015")
  const typed = by(start("[x]", "01"), "aa", [[1, 1, ""], [1, 0, "A"]])
  assert.deepEqual(typed.map(tx => tx.bytes), [
    "856f4a83702ede95014300010101010000000a010402041104130615053402420456045703700200010300000103010002020000017d0002017f0174000301037f0403017f0003165b785d0400",
    "856f4a83afc26d09015a01702ede95bd247a9589b9de330182c4937f88a38c3a3ac95ae757db434b4c8bb301aa010500000101010b010202021102130334024203560357017003710273020201020102017e037f01017e03017e0016417e01007f017f03",
  ])
})

test("how y was typed decides the join with z", () => {
  const base = start("ab"), z = by(base, "cc", [[1, 0, "z"]])
  for (const [group, joined] of [
    [[[1, 0, "y"]], "azyb"], [[[1, 0, "x"], [1, 1, "y"]], "ayzb"], [[[1, 0, "x"], [1, 1, ""], [1, 0, "y"]], "ayzb"],
  ]) {
    const y = by(base, "bb", group)
    for (const both of [join(y, z), join(z, y)]) assert.equal(read(both), joined)
  }
})

test("a group of one is a single splice; aliases have the same bytes", () => {
  const base = start("[abc]")
  for (let i = 0; i <= 5; i++) for (let n = 0; n <= 5 - i; n++) for (const insert of ["", "x", "\u{1f4a1}e\u0301"]) {
    assert.deepEqual(by(base, "bb", [[i, n, insert]]), textEdit(base, "bb", ["splice", ["t"], i, n, insert]))
  }
  for (const [group, [same]] of [
    [[[1, 0, "X"], [2, 0, "Y"]], [[1, 0, "XY"]]],
    [[[1, 1, ""], [1, 1, ""]], [[1, 2, ""]]],
    [[[1, 0, "P"], [3, 0, ""], [2, 1, ""]], [[1, 1, "P"]]],
  ]) assert.deepEqual(by(base, "bb", group), by(base, "bb", [same]))
  // Near misses: the same text, other rows.
  for (const [group, other] of [
    [[[1, 0, "Y"], [1, 0, "X"]], [[1, 0, "XY"]]],
    [[[2, 1, ""], [1, 1, ""]], [[1, 2, ""]]],
    [[[1, 1, ""], [1, 0, "P"]], [[1, 1, "P"]]],
    [[[1, 0, "P"], [2, 1, ""], [2, 0, "Q"]], [[1, 1, "PQ"]]],
  ]) {
    const [a, b] = [group, other].map(edits => by(base, "bb", edits))
    assert.equal(read(a), read(b))
    assert.notEqual(a[1].hash, b[1].hash)
  }
})

// All groups of two small splices on ab, followed by one more edit. Without
// receipts in between, a group and its splices one change at a time write the
// same operations: the model of single splices walks the whole history again
// for each, where groupEdit keeps its own slots.
test("a group writes the operations of its splices made one change at a time", () => {
  const base = by(start("ab"), "bb", [[1, 0, "Z"], [1, 1, ""]]), z = by(base, "cc", [[1, 0, "z"]])
  const edits = length => Array.from({ length: length + 1 }, (_, i) => Array.from({ length: length - i + 1 }, (_, n) =>
    ["", "x", "yz"].map(insert => [i, n, insert]))).flat(2)
  let count = 0
  for (const a of edits(2)) for (const b of edits(2 - a[1] + a[2].length)) {
    const whole = by(base, "bb", [a, b]), split = by(base, "bb", [a], [b]), made = split.slice(base.length)
    assert.equal(read(whole), read(split))
    assert.equal(whole.length, base.length + (made.length ? 1 : 0))
    if (!made.length) assert.equal(whole, base)
    assert.deepEqual(whole.slice(base.length).flatMap(tx => tx.ops), made.flatMap(tx => tx.ops))
    assert.equal(read(join(whole, z)), read(join(z, split)))
    const next = by(whole, "bb", [[0, 0, "!"]]).at(-1)
    assert.deepEqual([next.seq, next.start], [whole.at(-1).seq + 1, whole.at(-1).start + whole.at(-1).ops.length])
    count++
  }
  assert.equal(count, 423)
})

test("a group without effect changes nothing; one that erases its own text is a change", () => {
  const base = start("[]")
  assert.equal(by(base, "bb", [[1, 0, ""], [2, 0, ""], [0, 0, ""]]), base)
  const heads = join(by(base, "bb", [[1, 0, "B"]]), by(base, "cc", [[1, 0, "C"]]))
  assert.equal(by(heads, "bb", [[4, 0, ""]]), heads)
  assert.deepEqual(rows(by(base, "bb", [[1, 0, ""], [1, 0, "A"], [2, 0, ""]])[1]), [4, "+A<2@aa"])
  const gone = by(base, "bb", [[1, 0, "no"], [1, 2, ""]])
  assert.deepEqual([read(gone), gone.length], ["[]", 2])
  assert.deepEqual(rows(by(gone, "bb", [[1, 0, "A"]])[2]), [8, "+A<2@aa"])
})

test("a group depends on every head and resumes above everything received", () => {
  const base = start("[x]")
  const both = join(by(base, "bb", [[2, 0, "A"], [1, 1, ""], [1, 0, "C"]]), by(base, "cc", [[2, 0, "!"], [1, 1, ""]]))
  assert.equal(read(both), "[C!A]")
  const next = by(both, "cc", [[2, 2, "?"], [1, 1, ""]])
  assert.deepEqual(next.at(-1).deps, both.slice(1).map(tx => tx.hash).sort())
  assert.deepEqual([next.at(-1).seq, ...rows(next.at(-1))], [2, 8, "+?<7@bb", "-5@cc", "-5@bb", "-7@bb"])
  assert.deepEqual(observe(next).heads, [next.at(-1).hash])
})

test("positions and bounds follow each splice before them", () => {
  const ab = start("ab"), grown = by(ab, "bb", [[2, 0, "cd"], [4, 0, "e"]])
  assert.deepEqual([read(grown), ...rows(grown[1])], ["abcde", 4, "+c<3@aa", "+d<4@bb", "+e<5@bb"])
  const scalars = by(ab, "bb", [[0, 0, "\u{1f4a1}"], [1, 0, "e"], [2, 0, "\u0301"], [2, 1, ""], [2, 1, ""]])
  assert.equal(read(scalars), "\u{1f4a1}eb")
  for (const group of [
    [[2, 0, "c"], [4, 0, "e"]], [[0, 2, ""], [1, 0, "x"]], [[0, 1, ""], [0, 2, ""]], [[0, 0, "x"], [0, 0, "y"], [9, 0, ""]],
  ]) assert.throws(() => by(ab, "bb", group), /range within/)
})

test("refuse a group as a whole, and leave the history as it was", () => {
  const base = by(start("ab"), "bb", [[1, 0, "x"]]), copy = structuredClone(base)
  for (const bad of [
    undefined, null, [], {}, "splice", ["splice", ["t"], 0, 0, "x"], [null], splices([[0, 0, "x"]]).concat([["put", ["t"], { text: "" }]]),
    splices([[0, 0, "x"]]).concat([["splice", ["m"], 0, 0, "x"]]), splices([[0, 0, "x"], [0, 0, "\ud83d"]]),
    splices([[0, 0, "x"], [-1, 0, ""]]), splices([[0, 0, "x"], [0.5, 0, ""]]), splices([[0, 0, "x"], [0, 1]]),
  ]) assert.throws(() => groupEdit(base, "bb", bad), /^Error: expected/, JSON.stringify(bad))
  for (const from of [0, 4, 5.5, "9"]) assert.throws(() => groupEdit(base, "bb", splices([[0, 0, "x"]]), from), /above every known/)
  assert.throws(() => groupEdit([], "aa", splices([[0, 0, "x"]])), /^Error: expected/)
  assert.throws(() => groupEdit([], "aa", [["put", ["t"], { text: "" }]]), /expected a splice/)
  assert.deepEqual(base, copy)
  const next = by(base, "bb", [[0, 1, "y"], [0, 0, "z"]])
  for (const value of [next, next.at(-1), next.at(-1).ops, ...next.at(-1).ops]) assert.ok(Object.isFrozen(value))
  // The limit counts every operation, including those on erased text.
  const long = start("x".repeat(508))
  assert.equal(by(long, "bb", [[0, 0, "y"], [0, 1, ""], [0, 1, ""]]).length, 2)
  assert.throws(() => by(long, "bb", [[0, 0, "y"], [0, 1, ""], [0, 0, "y"], [0, 1, ""]]), /512 operations/)
})
