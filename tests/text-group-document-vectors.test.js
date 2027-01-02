import assert from "node:assert/strict"
import test from "node:test"
import { rle, sleb, uleb } from "../runner/format.js"
import { validate } from "../runner/schema.js"
import { groupDocumentVectors } from "../runner/text-group-document-vectors.js"
import { groupEdit } from "../runner/text-group-model.js"
import { groupVectors } from "../runner/text-group-vectors.js"
import { textCut } from "../runner/text-model.js"
import { canonicalTextBatch } from "../runner/text-splices.js"

const vectors = groupDocumentVectors(42), shared = groupVectors(42), extra = vectors.slice(shared.length)
const find = id => vectors.find(v => v.id === id)
const split = id => [parseInt(id), id.split("@")[1]]
const order = (a, b) => split(a)[0] - split(b)[0] || (split(a)[1] < split(b)[1] ? -1 : 1)

// A reading and an author that share no code with the model. A change is its
// actor, its greatest counter and its operations: a letter with the ID that it
// follows, or the target of a deletion. List a letter, then those that follow it
// from the greatest ID down. What follows an unknown letter is never reached.
function list(history) {
  const ops = history.flatMap(tx => tx.ops), gone = new Set(ops.map(op => op.target))
  const children = Map.groupBy(ops.filter(op => op.char !== undefined), op => op.anchor), listed = [], stack = [{ id: "_head" }]
  while (stack.length) {
    const node = stack.pop()
    if (node.char !== undefined) listed.push({ ...node, erased: gone.has(node.id) })
    stack.push(...(children.get(node.id) ?? []).toSorted((a, b) => order(a.id, b.id)))
  }
  return listed
}
const shown = history => list(history).filter(op => !op.erased)
const text = history => shown(history).map(op => op.char).join("")
function write(history, actor, group) {
  const first = Math.max(...history.map(tx => tx.max)) + 1, ops = [], after = [...history, { actor, ops }]
  const add = op => ops.push({ id: `${first + ops.length}@${actor}`, ...op })
  for (const [, , index, count, insert] of group) {
    const view = shown(after)
    let anchor = view[index - 1]?.id ?? "_head"
    for (const char of insert) {
      add({ anchor, char })
      anchor = ops.at(-1).id
    }
    for (const { id } of view.slice(index, index + count)) add({ target: id })
  }
  if (!ops.length) return history
  after.at(-1).max = first + ops.length - 1
  return after
}

// Read the model's rows as such a history. The text itself is left out.
const plain = history => history.map(({ actor, start, ops }) => ({ actor, max: start + ops.length - 1,
  ops: ops.filter(op => op.action !== "makeText").map(({ id, action, elem, value }) => action === "del" ? { id, target: elem } : { id, anchor: elem, char: value.str }) }))

// The schedule of text-documents.js. Each process knows a file, as reopen gives
// it back, and what is delivered to it later. left and late are never saved.
const files = ["base", "right", "joined", "next", "last", "fresh"]
function play(v, start, edit, reopen = history => history) {
  const a = v.leftActor ?? "bb", b = v.rightActor ?? "bc"
  const by = (history, actor, groups) => groups.reduce((past, group) => edit(past, actor, group), history)
  const base = reopen(start), left = by(base, a, v.left), right = by(base, b, v.right)
  const joined = [...reopen(right), ...left.slice(base.length)], next = edit(reopen(joined), a, v.next)
  const late = edit(reopen(right), b, v.late), merged = [...reopen(next), ...late.slice(right.length)]
  const last = edit(merged, b, v.last), fresh = edit(reopen(last), a, v.fresh)
  return { base, left, right, joined, next, late, merged, last, fresh, returned: reopen(fresh) }
}
const model = v => play(v, v.base, groupEdit)
const tree = (v, reopen) => play(v, plain(v.base), write, reopen)
const texts = (v, reopen) => Object.values(tree(v, reopen)).map(text)

const bulb = "\u{1f4a1}", dashes = "-".repeat(399), exes = "x".repeat(239), crossed = "-pA-oB-nC-mD-lE-kF-jG-iH-Ih-Jg-Kf-Le-Md-Nc-Ob-Pa" + dashes
// Worked by hand from the edits: base, left and right alone, joined, next, late on
// the right branch, next and late merged, last and fresh.
const expected = {
  "hidden-family": ["[x]", "[b]", "[x]", "[b]", "[b].!", "[xB]", "[Bb].!", "[Bbc", "Bf"],
  "hidden-sibling": ["[x]", "[b]", "[x]", "[b]", "[b].!", "[xB]", "[bB].!", "[bBc", "bf"],
  "shared-deletes": ["ad", "", "aR", "R", "N", "LR", "NL", "Z", "F"],
  "hidden-starts": ["P]", "PL", "PR", "PLR", "LN", "QR", "QLN", "", "G"],
  "deletes-only": ["abcdefgh", "acdfh", "cdefg", "cdf", "d", "ceg", "", "xYz", "Y"],
  "text-edge": [bulb + "abc", "", bulb + "abc", "", "", bulb + "Lbc", "L", "z", "F"],
  "deletion-edge": ["xy", "L", "xR", "LR", "LN", "xS", "LNS", "l", ""],
  "full-rows": [
    "-".repeat(415), "-A-B-C-D-E-F-G-H-I-J-K-L-M-N-O-P" + dashes, "-p-o-n-m-l-k-j-i-h-g-f-e-d-c-b-a" + dashes, crossed,
    ".".repeat(16) + crossed, ":".repeat(16) + "-p-o-n-m-l-k-j-i-h-g-f-e-d-c-b-a" + dashes, ":.".repeat(16) + crossed,
    ":.".repeat(16) + crossed + "fedcba9876543210", "+:+.".repeat(8) + ":.".repeat(8) + crossed + "fedcba9876543210",
  ],
  "full-operations": [exes + bulb, "", exes + bulb, "", "bc", exes + "l", "bcl", "m", ""],
  "full-changes": ["MLKJIHGFEDCBA", "qr", "u", "qru", "qN", "L", "qNL", "qZ", "F"],
}

test("hand-worked texts at every join and edit", () => {
  assert.deepEqual(vectors.slice(0, shared.length), shared)
  assert.deepEqual(extra.map(v => v.id), Object.keys(expected))
  for (const v of extra) assert.deepEqual(texts(v), [...expected[v.id], expected[v.id].at(-1)], v.id)
})

test("the model writes the same operations and shows the same texts", () => {
  for (const v of vectors) {
    const other = tree(v)
    for (const [stage, history] of Object.entries(model(v))) {
      assert.deepEqual(plain(history), other[stage], `${v.id}:${stage}`)
      assert.equal(Object.values(textCut(history).observation.state)[0].text, text(other[stage]), `${v.id}:${stage}`)
    }
  }
})

test("groups are valid and in bounds, and each new one writes a change", () => {
  const fields = ["id", "base", "input", "left", "right", "next", "late", "last", "fresh"]
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const v of extra) {
    assert.deepEqual(Object.keys(v), fields)
    play(v, v.base, (history, actor, group) => {
      validate("request", { op: "edit", doc: "a", do: group })
      assert.ok(group.length >= 1 && group.length <= 16, v.id)
      let size = Array.from(text(plain(history))).length
      for (const [action, path, index, count, insert] of group) {
        assert.deepEqual([action, path], ["splice", ["t"]])
        assert.ok(count || insert, v.id)
        assert.ok(index + count <= size, v.id)
        size += Array.from(insert).length - count
      }
      const after = groupEdit(history, actor, group)
      assert.equal(after.length, history.length + 1, v.id)
      assert.ok(after.at(-1).bytes.length <= 8192, v.id) // kept as evidence
      return after
    })
  }
})

test("histories reach but never exceed the limits of changes, actors, operations and bytes", () => {
  const sizes = Object.fromEntries(extra.map(v => {
    const { fresh } = model(v), ops = fresh.flatMap(tx => tx.ops)
    assert.deepEqual(canonicalTextBatch(v.input), v.base.map(tx => tx.bytes), v.id)
    assert.ok(v.input.every((hex, i) => hex === v.base[i].bytes ? hex.length <= 512 : hex.slice(16, 18) === "02"), v.id)
    canonicalTextBatch(fresh.map(tx => tx.bytes))
    return [v.id, [fresh.length, new Set(fresh.map(tx => tx.actor)).size, ops.length, ops.filter(op => op.action !== "del").length]]
  }))
  assert.deepEqual(sizes, {
    "hidden-family": [6, 3, 21, 12], "hidden-sibling": [6, 3, 21, 12], "shared-deletes": [19, 15, 66, 22], "hidden-starts": [9, 3, 60, 30],
    "deletes-only": [7, 3, 26, 13], "text-edge": [8, 3, 143, 72], "deletion-edge": [8, 3, 273, 136],
    "full-rows": [7, 3, 512, 512], "full-operations": [6, 3, 512, 256], "full-changes": [64, 16, 194, 79],
  })
  assert.equal(textCut(find("full-changes").base).observation.heads.length, 13)
})

// What a file says about a letter, erased or not: [ID, what it follows, itself,
// its deletions in the order of their IDs]. A deletion is nowhere else.
const stored = history => list(history).map(({ id, anchor, char }) =>
  [id, anchor, char, history.flatMap(tx => tx.ops).filter(op => op.target === id).map(op => op.id).sort(order)])

test("the hidden twins differ in one anchor, which no file before late can show", () => {
  const rows = (b, hidden) => [["2@aa", "_head", "[", []], ["3@aa", "2@aa", "x", ["7@bb"]], ...hidden, ["4@aa", "3@aa", "]", []]]
  const a = ["5@bb", "3@aa", "a", ["8@bb"]]
  assert.deepEqual(stored(tree(find("hidden-family")).joined), rows("5@bb", [a, ["6@bb", "5@bb", "b", []]]))
  assert.deepEqual(stored(tree(find("hidden-sibling")).joined), rows("3@aa", [["6@bb", "3@aa", "b", []], a]))
  const { late } = tree(find("hidden-family"))
  assert.deepEqual(late.at(-1).ops[0], { id: "5@bc", anchor: "3@aa", char: "B" })
})

test("twelve deletions of each letter are in the order of their counters, then actors", () => {
  const rows = new Map(stored(plain(find("shared-deletes").base)).map(row => [row[0], row])), authors = [["00", "02", "04", "06", "08", "0a"], ["01", "03", "05", "07", "09", "0b"]]
  const at = (counter, odd) => authors[odd].map(actor => `${counter}@${actor}`)
  assert.deepEqual(rows.get("3@aa"), ["3@aa", "2@aa", "b", [...at(6, 0), ...at(9, 1)]])
  assert.deepEqual(rows.get("4@aa"), ["4@aa", "3@aa", "c", [...at(8, 1), ...at(9, 0)]])
  // Each typed its own x, after a or after b, and erased that too.
  assert.deepEqual([rows.get("7@02"), rows.get("6@03")], [["7@02", "2@aa", "x", ["8@02"]], ["6@03", "3@aa", "x", ["7@03"]]])
  const { joined, late } = tree(find("shared-deletes"))
  assert.deepEqual(stored(joined).find(([id]) => id === "5@aa")[3], ["10@bb", "11@bc"])
  assert.deepEqual(late.at(-1).ops, [{ id: "12@bc", anchor: "2@aa", char: "L" }, { id: "13@bc", target: "2@aa" }])
})

// A file gives the last counter of each change but not the first, which readers
// find from the rows and deletions between that and the actor's change before.
function starts(history, rule) {
  const rows = stored(history), ids = rows.map(([id]) => id), deletions = rows.flatMap(([, , , links]) => links), seen = new Map()
  return history.map(({ actor, max }, i) => {
    const before = seen.get(actor) ?? 0
    seen.set(actor, max)
    if (!i) return 1 // the text itself has the first operation
    return rule({ before, max, own: list => list.map(split).filter(([n, by]) => by === actor && n > before && n <= max).map(([n]) => n), ids, deletions })
  })
}
const least = list => list.length ? Math.min(...list) : undefined
test("the start of every change follows from its last counter, rows and deletions together", () => {
  const right = ({ own, ids, deletions }) => least(own([...ids, ...deletions]))
  for (const v of vectors) {
    const all = model(v)
    for (const key of files) assert.deepEqual(starts(plain(all[key]), right), all[key].map(tx => tx.start), `${v.id}:${key}`)
  }
  const v = find("hidden-starts"), [, second, third] = v.base
  assert.deepEqual([second, third].map(tx => [tx.start, tx.start + tx.ops.length - 1]), [[30000, 30019], [60000, 60001]])
  assert.deepEqual(starts(plain(v.base), ({ own, ids }) => least(own(ids))), [1, 30018, undefined])
  assert.deepEqual(starts(plain(v.base), ({ before }) => before + 1), [1, 24, 30020])
  assert.deepEqual(second.ops.slice(0, 18).map(op => [op.action, op.elem]), Array.from({ length: 18 }, (_, i) => ["del", `${22 - i}@aa`]))
  assert.ok(Math.max(...tree(v).fresh.map(tx => tx.max)) < 65536)
})

test("an author who only deletes has no row in any file", () => {
  const all = tree(find("deletes-only"))
  const authors = history => new Set(list(history).map(op => split(op.id)[1]))
  for (const key of files) assert.equal(authors(all[key]).has("bb"), false)
  assert.ok(!authors(all.joined).has("bc") && authors(all.last).has("bc"))
  const links = Object.fromEntries(stored(all.merged).map(([, , char, links]) => [char, links]))
  assert.deepEqual(links, { a: ["10@bc"], b: ["11@bb", "11@bc"], c: ["14@bb"], d: ["14@bc"], e: ["12@bb"], f: ["13@bb", "13@bc"], g: ["10@bb"], h: ["12@bc"] })
})

// The size of every column that can reach 256 bytes here, before compression.
function columns(history) {
  const rows = stored(history), links = rows.flatMap(row => row[3]), actors = [...new Set(history.map(tx => tx.actor))].sort()
  const steps = ids => rle(ids.map(id => split(id)[0]).map((n, i, all) => n - (all[i - 1] ?? 0)), sleb).length
  const by = ids => rle(ids.map(id => actors.indexOf(split(id)[1])), uleb).length
  return {
    elements: steps(rows.map(row => row[1] === "_head" ? "0" : row[1])), ids: steps(rows.map(row => row[0])), idActors: by(rows.map(row => row[0])),
    text: rows.reduce((n, row) => n + Buffer.byteLength(row[2]), 0), counts: rle(rows.map(row => row[3].length), uleb).length,
    deletions: steps(links), deletionActors: by(links),
  }
}
test("a letter that nobody sees, or one more deletion, takes a column from 255 to 256 bytes", () => {
  for (const [id, column] of [["text-edge", "text"], ["deletion-edge", "deletions"]]) {
    const all = tree(find(id)), sizes = files.map(key => columns(all[key]))
    assert.deepEqual(sizes.slice(0, 2).map(size => size[column]), [255, 256])
    for (const size of sizes) assert.ok(Object.entries(size).every(([name, n]) => name === column || n < 256), id)
  }
  const { base, right, joined } = tree(find("text-edge"))
  assert.deepEqual([text(right), text(joined), list(joined).length], [text(base), "", 67])
})

test("vectors are reproducible and only the shared one depends on the seed", () => {
  for (const seed of [0, 42, 0x7fffffff]) assert.deepEqual(groupDocumentVectors(seed), [...groupVectors(seed), ...extra])
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => groupDocumentVectors(seed), RangeError)
})

// Wrong peers, each right until it reopens a file. Every later reading and edit
// follows from what they lost.
const without = (history, drop) => history.map(tx => ({ ...tx, ops: tx.ops.filter(op => !drop.has(op.id) && !drop.has(op.target)) }))
function lift(history, drop) {
  const anchors = new Map(history.flatMap(tx => tx.ops).filter(op => drop.has(op.id)).map(op => [op.id, op.anchor]))
  const up = id => anchors.has(id) ? up(anchors.get(id)) : id
  return without(history, drop).map(tx => ({ ...tx, ops: tx.ops.map(op => op.anchor ? { ...op, anchor: up(op.anchor) } : op) }))
}
const erased = history => new Set(list(history).filter(op => op.erased).map(op => op.id))
// Letters that the change which typed them also erased.
const unseen = history => new Set(history.flatMap(({ ops }) => ops.filter(op => ops.some(({ target }) => target === op.id)).map(op => op.id)))
const rowAuthors = history => new Set(list(history).map(op => split(op.id)[1]))
const faults = [
  ["erased letters are left out", h => without(h, erased(h)), extra.map(v => v.id).filter(id => id !== "full-rows")],
  ["what follows an erased letter moves up", h => lift(h, erased(h)), ["hidden-family", "hidden-sibling", "shared-deletes", "text-edge", "deletion-edge", "full-operations", "full-changes"]],
  ["letters erased by the change that typed them are left out", h => without(h, unseen(h)), ["hidden-family", "hidden-starts", "full-operations", "full-changes"]],
  ["what follows such a letter moves up", h => lift(h, unseen(h)), ["hidden-family"]],
  ["deletions by authors without a row are forgotten", h => h.map(tx => ({ ...tx, ops: tx.ops.filter(op => !op.target || rowAuthors(h).has(tx.actor)) })), ["shared-deletes", "deletes-only", "text-edge", "full-operations"]],
  ["the first deletion of a change without rows is forgotten", h => h.map(tx => tx.ops.length && tx.ops.every(op => op.target) ? { ...tx, ops: tx.ops.slice(1) } : tx), ["hidden-starts", "deletes-only", "full-operations"]],
]
for (const [name, reopen, ids] of faults) test(`texts expose: ${name}`, () => {
  for (const id of ids) assert.notDeepEqual(texts(find(id), reopen), texts(find(id)), id)
})

test("the first hidden twin turns into the second if b moves up to x", () => {
  assert.deepEqual(texts(find("hidden-family"), h => lift(h, unseen(h))), texts(find("hidden-sibling")))
})
