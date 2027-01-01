import { test } from "node:test"
import assert from "node:assert/strict"
import { chunk, documentBody } from "../runner/format.js"
import { mapEdit } from "../runner/map-model.js"
import { reconstructDocument } from "../runner/read-reconstruction.js"
import { verifyMapDocument, verifyRegisterDocument } from "../runner/register-document-witness.js"

const encode = ({ changes, ops, ...options }) => chunk(0, documentBody(changes, ops, options)).toString("hex")
const replace = (spec, bytes) => columns => columns.map(c => c[0] === spec ? [spec, Buffer.from(bytes)] : c)

// Two distinct maps at the same path. Even after both are removed, the
// overwrite and concurrent child delete must still target the first map.
const make = ["put", ["p"], { map: {} }]
const left = mapEdit(mapEdit([], "aa", make), "aa", ["put", ["p", "x"], { bool: true }])
const right = mapEdit(mapEdit([], "aa00", make), "aa00", ["put", ["p", "x"], { bool: false }])
const joined = [...left, ...right,
  mapEdit(left, "bb", ["put", ["p", "x"], { null: null }]).at(-1),
  mapEdit(left, "cc", ["del", ["p", "x"]]).at(-1)]
const removed = mapEdit(joined, "dd", ["del", ["p"]])

function example(remove = true) {
  const actors = ["aa", "aa00", "bb", "cc"]
  const changes = [
    { actor: 1, seq: 1, maxOp: 1 },
    { actor: 0, seq: 1, maxOp: 1 },
    { actor: 0, seq: 2, maxOp: 2, deps: [1] },
    { actor: 1, seq: 2, maxOp: 2, deps: [0] },
    { actor: 3, seq: 1, maxOp: 3, deps: [2] },
    { actor: 2, seq: 1, maxOp: 3, deps: [2] },
  ]
  const ops = [
    { key: "p", action: 0, meta: 0, id: [0, 1] },
    { key: "p", action: 0, meta: 0, id: [1, 1] },
    { obj: [0, 1], key: "x", id: [0, 2], meta: 2, links: [[3, 3], [2, 3]] },
    { obj: [0, 1], key: "x", id: [2, 3], meta: 0 },
    { obj: [1, 1], key: "x", id: [1, 2], meta: 1 },
  ]
  if (remove) {
    actors.push("dd")
    changes.push({ actor: 4, seq: 1, maxOp: 4, deps: [5, 3, 4] })
    ops[0].links = [[4, 4]]
    ops[1].links = [[4, 4]]
    return { actors, changes, ops, heads: [removed.at(-1).hash], index: [6] }
  }
  const tips = [joined[3].hash, joined[5].hash, joined[4].hash]
  const heads = tips.toSorted()
  return { actors, changes, ops, heads, index: heads.map(h => tips.indexOf(h) + 3) }
}

test("physical order follows object IDs; siblings, dependency and successor groups admit permutations", () => {
  for (const remove of [false, true]) {
    const doc = example(remove)
    const history = remove ? removed : joined
    verifyMapDocument(encode(doc), history)
    doc.ops[2].links.reverse()
    if (remove) doc.changes[6].deps.reverse()
    doc.index = []
    doc.edit = replace(1, [0, 1, 0, 1, 0x7d, 0, 0, 1])
    verifyMapDocument(encode(doc), history)
    for (const check of [reconstructDocument, verifyRegisterDocument]) {
      assert.throws(() => check(encode(doc), history), { kind: "unsupported", message: /column 0x1/ })
    }
  }
})

test("root-only makeMap omits both object columns, unlike child writes", () => {
  const doc = { actors: ["aa"], changes: [{ seq: 1, maxOp: 1 }], heads: [left[0].hash],
    ops: [{ key: "p", id: [0, 1], action: 0, meta: 0 }] }
  verifyMapDocument(encode(doc), left.slice(0, 1))
  doc.edit = replace(1, [0, 1])
  assert.throws(() => verifyMapDocument(encode(doc), left.slice(0, 1)), /missing column/)
})

test("rechecksummed saves cannot redirect detached rows or forge deletes, history or tips", () => {
  for (const [reason, mutate] of [
    [/object/, d => { d.ops[2].obj = [1, 1] }],
    [/object/, d => { d.ops[3].obj = [0, 2] }],
    [/object actor/, d => { d.ops[4].obj = [5, 1] }],
    [/object/, d => { d.ops[0].obj = [0, 0] }],
    [/partial object/, d => { d.ops[2].obj = [null, 1] }],
    [/partial object/, d => { d.ops[2].obj = [0, null] }],
    [/object/, d => { for (const op of d.ops) delete op.obj }],
    [/operation count/, d => { d.ops.splice(2, 1) }],
    [/operation count/, d => { d.ops.push({ key: "p", id: [4, 4], action: 3, meta: 0 }) }],
    [/expected put/, d => { [d.ops[3], d.ops[4]] = [d.ops[4], d.ops[3]] }],
    [/assignment/, d => { d.ops[0].action = 1 }],
    [/assignment/, d => { d.ops[1].meta = 2 }],
    [/assignment/, d => { d.ops[3].action = 0 }],
    [/assignment/, d => { d.ops[4].meta = 2 }],
    [/key/, d => { d.ops[2].key = "y" }],
    [/successor count/, d => { d.ops[0].links = [] }],
    [/successors/, d => { d.ops[2].links[0] = [2, 3] }],
    [/extra successor/, d => { d.edit = replace(0x81, [0x7b, 4, 4, 3, 2, 0]) }],
    [/dependencies/, d => { d.changes[6].deps = [2, 3, 4] }],
    [/duplicate dependency/, d => { d.changes[6].deps = [5, 3, 3] }],
    [/out-of-order/, d => { d.changes[2].deps = [3] }],
    [/maximum/, d => { d.changes[4].maxOp++ }],
    [/head index/, d => { d.index = [4] }],
    [/head-hash/, d => { d.heads = [joined[4].hash] }],
  ]) {
    const doc = example()
    mutate(doc)
    assert.throws(() => verifyMapDocument(encode(doc), removed), { kind: "invalid", message: reason })
  }
  const doc = example(false)
  doc.index.reverse()
  assert.throws(() => verifyMapDocument(encode(doc), joined), /head index/)
})

test("nullable RLE is bounded and confined to the two object columns", () => {
  for (const [spec, bytes, message, kind = "invalid"] of [
    [1, [0, 0], /empty null run/],
    [1, [0, 5], /all-null/],
    [2, [0, 2, 2, 1], /equal-length/],
    [1, [0, 0x81, 4], /assignments/, "unsupported"],
    [2, [2, 1, 0, 0xff, 3], /assignments/, "unsupported"],
    [0x21, [0, 5], /null run/],
    [0x83, [0, 4], /null run/],
  ]) {
    const hex = encode({ ...example(), edit: replace(spec, bytes) })
    assert.throws(() => verifyMapDocument(hex, removed), { kind, message })
  }
  const doc = example()
  doc.editChanges = replace(1, [0, 7])
  assert.throws(() => verifyMapDocument(encode(doc), removed), /null run/)
  doc.edit = columns => columns.map(([spec, data]) => [spec === 1 ? 9 : spec, data])
  assert.throws(() => verifyMapDocument(encode(doc), removed), /compressed column/)
})

test("object counters precede actors, and child keys compare as UTF-8 bytes", () => {
  let history = mapEdit([], "ff", make)
  for (const edit of [
    ["put", ["q"], { map: {} }],
    ["put", ["p", "💡"], { bool: true }],
    ["put", ["p", "\ue000"], { bool: true }],
    ["put", ["q", "a"], { bool: true }],
  ]) history = mapEdit(history, "aa", edit)
  const doc = {
    actors: ["aa", "ff"], heads: [history.at(-1).hash],
    changes: [{ actor: 1, seq: 1, maxOp: 1 }, ...[1, 2, 3, 4].map(seq => ({ actor: 0, seq, maxOp: seq + 1, deps: [seq - 1] }))],
    ops: [
      { key: "p", id: [1, 1], action: 0, meta: 0 },
      { key: "q", id: [0, 2], action: 0, meta: 0 },
      { obj: [1, 1], key: "\ue000", id: [0, 4] },
      { obj: [1, 1], key: "💡", id: [0, 3] },
      { obj: [0, 2], key: "a", id: [0, 5] },
    ],
  }
  verifyMapDocument(encode(doc), history)
  ;[doc.ops[2], doc.ops[3]] = [doc.ops[3], doc.ops[2]]
  assert.throws(() => verifyMapDocument(encode(doc), history), /expected put/)
})
