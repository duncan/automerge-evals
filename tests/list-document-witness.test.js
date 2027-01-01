import { test } from "node:test"
import assert from "node:assert/strict"
import { chunk, documentBody } from "../runner/format.js"
import { listEdit, listVectors } from "../runner/list-model.js"
import { mapEdit } from "../runner/map-model.js"
import { reconstructDocument } from "../runner/read-reconstruction.js"
import { verifyListDocument, verifyMapDocument, verifyRegisterDocument } from "../runner/register-document-witness.js"

const encode = ({ changes, ops, ...options }) => chunk(0, documentBody(changes, ops, options)).toString("hex")
const replace = (spec, bytes) => columns => columns.map(c => c[0] === spec ? [spec, Buffer.from(bytes)] : c)
const omit = (...specs) => columns => columns.filter(c => !specs.includes(c[0]))
const id = tx => `${tx.start}@${tx.actor}`
const author = (history, actor, ...edits) => edits.reduce((h, edit) => listEdit(h, actor, edit), history)

function histories(seed) {
  return new Map(listVectors(seed).map(v => {
    const left = author(v.base, "bb", ...v.left), right = author(v.base, v.rightActor, ...v.right)
    const joined = [...left, ...right.slice(v.base.length)]
    const end = author(author(author(joined, "bb", v.next), v.rightActor, v.last), "bc", v.fresh)
    return [v.id, { joined, end }]
  }))
}

// The caller states the physical row order, so the witness's own tree walk is
// never the source of an expectation.
function build(history, order) {
  const actors = [...new Set(history.map(tx => tx.actor))].sort()
  const ref = name => {
    const [counter, actor] = name.split("@")
    return [actors.indexOf(actor), Number(counter)]
  }
  const at = hash => history.findIndex(tx => tx.hash === hash)
  const changes = history.map(tx => ({ actor: actors.indexOf(tx.actor), seq: tx.seq, maxOp: tx.start, deps: tx.deps.map(at) }))
  const ops = order.split(" ").map(name => {
    const tx = history.find(tx => id(tx) === name), make = tx.action === "makeList"
    return {
      id: ref(name), obj: make ? null : ref(tx.object), key: make ? tx.key : null,
      elem: make ? null : tx.elem === "_head" ? [null, 0] : ref(tx.elem),
      insert: tx.action === "insert", action: make ? 2 : 1,
      meta: make ? 0 : [null, false, true].indexOf(tx.value.bool ?? null),
      links: history.filter(tx => tx.pred.includes(name)).map(tx => ref(id(tx)))
        .sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    }
  })
  const parents = new Set(history.flatMap(tx => tx.deps))
  const heads = history.map(tx => tx.hash).filter(hash => !parents.has(hash)).sort()
  return { actors, changes, ops, heads, index: heads.map(at) }
}

// Operation rows observed in saves by the public APIs of Rust 0.13.0
// (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381), from these synthetic histories.
const orders = {
  "empty-middle": "1@aa 3@bb 6@bc 2@bb00 4@bb 2@bb",
  "counter-first": "1@aa 8@aa 9@bb 13@bc 10@bb 9@bb00 11@bb",
  "dead-sibling": "1@aa 2@aa 3@bb00 4@bb00 6@bb 7@bb00 3@bb",
  "late-tombstones": "1@aa 2@aa 3@aa 7@bb00 9@bb00 5@bb00 8@bb 4@aa 6@bb00",
  "put-delete": "1@aa 2@aa 4@bb 3@aa 4@bb00 6@bb 7@bb00",
  "different-puts": "1@aa 4@bb 2@aa 3@bb 3@bb00",
  "equal-puts": "1@aa 2@aa 6@bb00 7@bc 3@aa 4@bb 4@bb00",
  "both-delete": "1@aa 2@aa 6@bb 8@bc 3@aa 4@aa",
  "shifted-replace": "1@aa 2@aa 3@aa 4@0100 4@bb 6@bb 7@0100",
  "seeded-42": "63@aa 64@aa 65@aa 68@bb00 66@bb00 67@bb 66@bb",
}
const late = histories(42).get("late-tombstones")
const example = () => build(late.end, orders["late-tombstones"])

test("one save by both pinned products and every final history in observed row order", () => {
  const saved = "856f4a83fca8f41d00f2010401aa01bb02bb0001bc013cc690a836be0501d36d497fe9c3ea219b2922a4d886ed65915c2423ebc7587207010c030b130823024008430e56020d010402041108130c15072108230934064204560a80010b81010783010604007d01020102027d0102030401787d0001000100017d05017d00010004010c007f0008017f0202017f0003017f0002017b02017e03010c070001080000010801000204007f02020000017d00020102007d027e017f03612f7e0008030003027d01000203017a04027c037c020102010201027f02080103007f01020202007f0102007f0202007e010002017e010202017f037b0502017e040b"
  verifyListDocument(saved, late.end)
  const all = histories(42)
  assert.deepEqual([...all.keys()], Object.keys(orders))
  for (const [name, { end }] of all) {
    const doc = build(end, orders[name])
    assert.equal(verifyListDocument(encode(doc), end), undefined, name)
    // Any two neighboring rows exchanged are out of order, visible or not.
    for (let i = 1; i < doc.ops.length; i++) {
      const ops = doc.ops.with(i, doc.ops[i - 1]).with(i - 1, doc.ops[i])
      assert.throws(() => verifyListDocument(encode({ ...doc, ops }), end), { kind: "invalid", message: /^expected / }, `${name} ${i}`)
    }
  }
})

test("empty, unfilled and head-only lists omit columns without reference values", () => {
  verifyListDocument(encode({ actors: [], changes: [], ops: [], heads: [],
    edit: () => [], editChanges: () => [] }), [])
  const made = author([], "aa", ["put", ["l"], { list: [] }])
  const one = author(made, "aa", ["insert", ["l", 0], { null: null }])
  const two = author(one, "bb", ["insert", ["l", 0], { bool: true }])
  for (const [history, order, absent] of [
    [made, "1@aa", [0x01, 0x02, 0x11, 0x13]], [one, "1@aa 2@aa", [0x11]], [two, "1@aa 3@bb 2@aa", [0x11]],
  ]) {
    const doc = build(history, order)
    doc.edit = columns => {
      assert.deepEqual(columns.filter(c => c[0] < 0x15 && !c[1]).map(c => c[0]), absent)
      return columns
    }
    verifyListDocument(encode(doc), history)
    for (const spec of absent) {
      doc.edit = replace(spec, [0, history.length])
      assert.throws(() => verifyListDocument(encode(doc), history), { kind: "invalid", message: /missing column|all-null/ })
    }
  }
})

test("independent changes, dependency groups and RLE may vary; both tips of a join are required", () => {
  const order = "1@aa 2@aa 3@aa 7@bb00 5@bb00 4@aa 6@bb00"
  const { joined } = late
  const reordered = [...joined.slice(0, 4), ...joined.slice(6), ...joined.slice(4, 6)]
  for (const history of [joined, reordered]) {
    const doc = build(history, order)
    assert.equal(doc.heads.length, 2)
    verifyListDocument(encode(doc), joined)
    verifyListDocument(encode({ ...doc, index: [], edit: replace(0x42, [0x79, 2, 1, 1, 1, 1, 1, 1]) }), joined)
    assert.throws(() => verifyListDocument(encode({ ...doc, index: doc.index.toReversed() }), joined), /head index/)
    assert.throws(() => verifyListDocument(encode({ ...doc, heads: doc.heads.slice(1), index: [] }), joined), /head-hash/)
  }
  const doc = example()
  const join = doc.changes.find(c => c.deps.length === 2)
  join.deps.reverse()
  verifyListDocument(encode(doc), late.end)
})

test("list successors ascend by numeric counter, then actor bytes", () => {
  const base = listEdit(author([], "aa", ["put", ["l"], { list: [] }]), "aa", ["insert", ["l", 0], { null: null }], 8)
  const branch = (actor, value, start) => listEdit(base, actor, ["put", ["l", 0], { bool: value }], start).at(-1)
  // Neither text order (10 before 9) nor actor length (0100 after bb) applies.
  const history = [...base, branch("0100", true, 10), branch("bb", false, 9), branch("bb00", true, 9)]
  const tied = [...base, branch("bb", true), branch("0100", false), branch("bb00", true)]
  for (const [transactions, order, links] of [
    [history, "1@aa 8@aa 9@bb 9@bb00 10@0100", [[2, 9], [3, 9], [0, 10]]],
    [tied, "1@aa 8@aa 9@0100 9@bb 9@bb00", [[0, 9], [2, 9], [3, 9]]],
  ]) {
    const doc = build(transactions, order)
    assert.deepEqual(doc.ops[1].links, links)
    verifyListDocument(encode(doc), transactions)
    for (const [a, b] of [[0, 1], [1, 2], [0, 2]]) {
      doc.ops[1].links = links.with(a, links[b]).with(b, links[a])
      assert.throws(() => verifyListDocument(encode(doc), transactions), { kind: "invalid", message: /successor order for 8@aa/ })
    }
  }
})

// Rows of the example: list, 2@aa, deleted slot 3@aa with its restoring put,
// two later insertions after it, a put on the second, deleted 4@aa, its child.
test("rechecksummed saves cannot move items, revive tombstones or forge links and history", () => {
  for (const [reason, mutate] of [
    [/wrong element/, d => { d.ops[8].elem = [2, 5] }], // the nearest visible slot, not the tombstone
    [/wrong element/, d => { d.ops[2].elem = [null, 0] }],
    [/wrong element/, d => { d.ops[1].elem = [0, 2] }],
    [/wrong element/, d => { d.ops[1].elem = null }],
    [/wrong element/, d => { d.ops[0].elem = [null, 0] }],
    [/wrong element/, d => { d.ops[3].elem = [0, 2] }], // updates the preceding item
    [/wrong element/, d => { d.ops[4].elem = [2, 7] }], // the current value instead of its slot
    [/wrong element/, d => { d.ops[6].elem = [1, 5] }],
    [/partial element/, d => { d.ops[1].elem = [null, 2] }],
    [/partial element/, d => { d.ops[2].elem = [0, null] }],
    [/element actor/, d => { d.ops[2].elem = [4, 2] }],
    [/insert flag/, d => { d.ops[3].insert = true }],
    [/insert flag/, d => { d.ops[7].insert = false }],
    [/insert flag/, d => { d.ops[0].insert = true }],
    [/wrong object/, d => { d.ops[4].obj = [1, 1] }],
    [/wrong object/, d => { d.ops[4].obj = null }],
    [/wrong object/, d => { d.ops[0].obj = [0, 1] }],
    [/partial object/, d => { d.ops[4].obj = [null, 1] }],
    [/object actor/, d => { d.ops[4].obj = [4, 1] }],
    [/wrong key/, d => { d.ops[0].key = "a" }],
    [/wrong key/, d => { d.ops[0].key = null; d.ops[1].key = "a/~" }],
    [/wrong key/, d => { d.ops[3].key = "a/~" }],
    [/operation count/, d => { d.ops.splice(7, 1) }],
    [/operation count/, d => { d.ops.push({ ...d.ops[7], id: [1, 6], insert: false, action: 3, links: [] }) }],
    [/expected insert/, d => { d.ops[7].id = [1, 4] }],
    [/operation actor/, d => { d.ops[7].id = [4, 4] }],
    [/assignment/, d => { d.ops[0].action = 0 }],
    [/assignment/, d => { d.ops[0].meta = 1 }],
    [/assignment/, d => { d.ops[7].action = 2 }],
    [/assignment/, d => { d.ops[7].meta = 1 }],
    [/assignment/, d => { d.ops[6].meta = 2 }],
    [/successor count/, d => { d.ops[7].links = [] }],
    [/successor count/, d => { d.ops[2].links.pop() }],
    [/successor count/, d => { d.ops[4].links = [[3, 10]] }],
    [/wrong successors/, d => { d.ops[2].links[0] = [1, 6] }], // the other concurrent delete
    [/wrong successors/, d => { d.ops[7].links[0] = [1, 5] }],
    [/successor actor/, d => { d.ops[7].links[0] = [4, 6] }],
    [/list actors/, d => { d.actors.push("dd") }],
    [/change count/, d => { d.changes.push({ actor: 3, seq: 2, maxOp: 11, deps: [10] }) }],
    [/duplicate/, d => { d.changes[2].seq = 2; d.changes[3].seq = 2 }],
    [/maximum/, d => { d.changes[10].maxOp++ }],
    [/wrong dependencies/, d => { d.changes[10].deps = [8] }],
    [/out-of-order/, d => { d.changes[4].deps = [4] }],
    [/head index/, d => { d.index = [8] }],
    [/head-hash/, d => { d.heads = [late.end.at(-2).hash] }],
  ]) {
    const doc = example()
    mutate(doc)
    assert.throws(() => verifyListDocument(encode(doc), late.end), { kind: "invalid", message: reason }, String(mutate))
  }
})

test("missing, null and oversized list columns are rejected", () => {
  for (const [edit, message, kind = "invalid"] of [
    [omit(0x01), /missing column 0x1$/],
    [omit(0x02), /missing column 0x2$/],
    [omit(0x01, 0x02), /missing column 0x1$/],
    [omit(0x13), /missing column 0x13/],
    [omit(0x11), /partial element/],
    [omit(0x15), /missing column 0x15/],
    [omit(0x34), /omitted column 0x34/, "unsupported"],
    [replace(0x15, [0, 9]), /all-null/],
    [replace(0x13, [0, 9]), /all-null/],
    [replace(0x11, [0, 0]), /empty null run/],
    [replace(0x11, [0, 2, 6, 0]), /equal-length/],
    [replace(0x34, [1, 7]), /equal-length/],
    [replace(0x34, [1, 0x80, 4]), /assignments/, "unsupported"],
    [replace(0x13, [0, 1, 0x80, 4, 0]), /assignments/, "unsupported"],
    [replace(0x21, [0, 9]), /null run/],
    [replace(0x42, [0, 9]), /null run/],
    [replace(0x83, [0, 5]), /null run/],
    [columns => columns.map(([spec, data]) => [spec === 0x13 ? 0x1b : spec, data]), /compressed column/, "unsupported"],
  ]) {
    const hex = encode({ ...example(), edit })
    assert.throws(() => verifyListDocument(hex, late.end), { kind, message }, String(message))
  }
  const doc = { ...example(), editChanges: replace(0x13, [0, 11]) }
  assert.throws(() => verifyListDocument(encode(doc), late.end), { kind: "invalid", message: /null run/ })
})

test("atomic, register, map and list layouts remain distinct", () => {
  for (const check of [reconstructDocument, verifyRegisterDocument, verifyMapDocument]) {
    assert.throws(() => check(encode(example()), late.end), { kind: "unsupported", message: /column 0x1/ })
  }
  const list = author([], "aa", ["put", ["x"], { list: [] }])
  const map = mapEdit([], "aa", ["put", ["x"], { map: {} }])
  const scalar = mapEdit([], "aa", ["put", ["x"], { bool: true }])
  const checks = [[verifyListDocument, list, 2, 0], [verifyMapDocument, map, 0, 0], [verifyRegisterDocument, scalar, 1, 2]]
  for (const [, [tx], action, meta] of checks) {
    const doc = { heads: [tx.hash], changes: [{ seq: 1, maxOp: 1 }], ops: [{ key: "x", id: [0, 1], action, meta }] }
    for (const [check, own] of checks) {
      if (own[0] === tx) check(encode(doc), own)
      else assert.throws(() => check(encode(doc), own), { kind: "invalid", message: /assignment/ })
    }
    for (const [check, own] of checks.slice(1)) {
      doc.edit = replace(0x34, [0, 1])
      assert.throws(() => check(encode(doc), own), { kind: "unsupported", message: /insert operation/ })
      doc.edit = replace(0x15, [0, 1])
      assert.throws(() => check(encode(doc), own), { kind: "invalid", message: /null run/ })
    }
  }
})

test("an orphaned scheduled insertion is an internal error, not a bad save", () => {
  const broken = late.end.map(tx => tx.elem === "4@aa" && tx.action === "insert" ? { ...tx, elem: "9@aa" } : tx)
  assert.throws(() => verifyListDocument(encode(example()), broken), e => /one tree/.test(e.message) && !e.kind)
})
