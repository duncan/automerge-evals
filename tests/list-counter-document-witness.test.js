import { test } from "node:test"
import assert from "node:assert/strict"
import { counterEdit } from "../runner/counter-model.js"
import { chunk, documentBody, sleb } from "../runner/format.js"
import { listCounterVectors } from "../runner/list-counter-changes.js"
import { listCounterCut, listCounterEdit } from "../runner/list-counter-model.js"
import { listEdit } from "../runner/list-model.js"
import { reconstructDocument } from "../runner/read-reconstruction.js"
import {
  verifyCounterDocument, verifyListCounterDocument, verifyListDocument, verifyMapDocument, verifyRegisterDocument,
} from "../runner/register-document-witness.js"

const n = { null: null }, t = { bool: true }, f = { bool: false }
const int = i => ({ int: String(i) }), counter = i => ({ counter: String(i) })
const ins = (i, value) => ["insert", ["l", i], value], put = (i, value) => ["put", ["l", i], value]
const inc = (i, delta) => ["inc", ["l", i], String(delta)], del = i => ["del", ["l", i]]
const author = (history, actor, ...edits) => edits.reduce((h, edit) => listCounterEdit(h, actor, edit), history)
const made = author([], "aa", ["put", ["l"], { list: [] }])
const id = tx => `${tx.start}@${tx.actor}`
const encode = ({ changes, ops, ...options }) => chunk(0, documentBody(changes, ops, options)).toString("hex")
const replace = (spec, bytes) => columns => columns.map(c => c[0] === spec ? [spec, bytes && Buffer.from(bytes)] : c)

// The caller states the physical row order, so the witness's own tree walk is
// never the source of an expectation. Bytes here are only a carrier: the pinned
// saves and literal payloads below do not come from this writer.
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
    const value = make ? n : tx.action === "inc" ? int(tx.delta) : tx.value
    const bytes = sleb(value.int ?? value.counter ?? 0)
    return {
      id: ref(name), obj: make ? null : ref(tx.object), key: make ? tx.key : null,
      elem: make ? null : tx.elem === "_head" ? [null, 0] : ref(tx.elem),
      insert: tx.action === "insert", action: { makeList: 2, inc: 5 }[tx.action] ?? 1,
      meta: value.int ? bytes.length * 16 + 4 : value.counter ? bytes.length * 16 + 8 : [null, false, true].indexOf(value.bool ?? null),
      value: value.int || value.counter ? bytes.toString("hex") : "",
      links: history.filter(s => s.pred.includes(name)).map(s => ref(id(s))).sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    }
  })
  const { heads } = listCounterCut(history).observation
  return { actors, changes, ops, heads, index: heads.map(at) }
}

// As in the routes: late is concurrent with both left and next.
const histories = seed => new Map(listCounterVectors(seed).map(v => {
  const left = author(v.base, "bb", ...v.left), right = author(v.base, v.rightActor, ...v.right)
  const late = author(right, v.rightActor, v.late).slice(right.length)
  const joined = [...author([...left, ...right.slice(v.base.length)], "bb", ...v.next), ...late]
  return [v.id, { joined, end: author(author(joined, v.rightActor, v.last), "bc", ...v.fresh) }]
}))
const all = histories(42)

// Operation rows and whole files observed in saves by the public APIs of Rust
// 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381), from these synthetic histories.
// The peers received every change. None of this depends on a live increment.
const orders = {
  "counted-once": "1@aa 2@aa 6@aa 6@ab 6@ac 7@bb 9@bb00 3@aa 4@aa 5@aa 7@bb00",
  "zero-once": "1@aa 2@aa 3@aa 5@aa 5@ab 5@ac 7@bb 4@aa 8@bb 9@bb00 10@bc",
  "hidden-counter": "1@aa 2@aa 3@aa 5@bb 5@bb00 6@bb00 7@bb 10@bc 4@aa 8@bb 9@bb00",
  "partial-late": "1@aa 4@bb00 2@aa 4@bb 5@bb 5@bb00 6@bb 6@bb00 7@bb00 8@bc 3@aa",
  "deleted-late": "1@aa 6@bb00 7@bc 2@aa 4@bb00 5@bb00 3@aa 5@bb",
  "replaced-late": "1@aa 2@aa 4@bb 4@bb00 5@bb00 6@bc 5@bb 3@aa",
  "emptied-slot": "1@aa 2@aa 4@aa 4@ab 5@bb 6@bb 7@bb00 8@bc 9@bc 3@aa",
  "shifted-sum": "1@aa 4@bb00 2@aa 4@bb 5@bb00 6@bb00 7@bb00 8@bc 9@bc 3@aa",
  "plain-lowest": "1@aa 2@aa 3@aa 5@aa 5@ab 5@ac 6@bb00 7@bb 10@bc 4@aa 8@bb",
  "wide-total": "1@aa 2@aa 4@bb 4@bb00 5@bb 5@bb00 6@bb00 7@bc 3@aa",
  "typed-insert": "1@aa 3@bb 4@bb 5@bb 6@bb00 7@bc 2@aa 3@bb00",
  "seeded-42": "1@aa 4@bb00 6@bb00 8@bc 9@bc 2@aa 4@bb 5@bb00 6@bb 7@bb00 3@aa",
}
const saves = {
  "zero-once": "856f4a83927712cf009b020601aa01ab01ac01bb02bb0001bc012aa78a5d1813c3f5e4337442269e7ef368fa477ad9bdf6c6c3dab6de4279219f07010c030a13092302400b431356020e010402041104130c1507210a230c34054208560c570580010c81010f83010d05007c0102030402037e040505017f7c03000201027f050102007e010004010d007f000601020302017e02017f00030102007d02017e02017a7e03027f02010d0700010a0000010a010002090000017d00020104007f0102007f03612f7e000a0400790102030003040503017f0202007d027d04020101020401037f0205017f05040175000200181418140102001403030300057d00010303027f0003017f007703000102040304030402037e04057e067f020002017d7f017f04010c",
  "emptied-slot": "856f4a83cd6708bf008d020501aa01ab01bb02bb0001bc0199e6df425abfdf26f4a88ef8b2bfefa117faac4beef11f8e7faa2f496c6a95b907010a030b13082302400b430d56020e010402041109130c1507210c23093408420b560b570480010c81010883010804007b0102030203020404017f7d02007c01007f0104017d00010004010b007f00040102027e010202017f0002017a00027f017f0204010b0700010900000109010002040002027e040000017e000203007c0400027a7f03612f7e000903007f0102027f0302047f0002017e020005017f7a01010301010101017f0203017f0503017e05017600011800140100181402000000017f0002027b0100010001020079000102030203047d040001020002020a",
  "wide-total": "856f4a83d66247800083020401aa01bb02bb0001bc01fc656a534f5f34a2a3e038733729ee57d368f9eb8fdd232e15cb4af15f239c0007010a0309130823024009430d56020e01040204110413071507210b230b340442075609571b80010581010883010703007d01020102027f0303017a7e000100017e04017d000100020109007f0004017c020102017f0002017f0002017c00027f02090700010800000108010002070000017e000206007f03612f7e000802007d01020102027e030002017c0200010002017f7c010106017e020106057f017d00581404547e1401ffffffff0701ffffffff07808080807880808080788080808078017e000607007d01020102027f037c04000100020108",
}

test("saves by both pinned products, and every scheduled history in observed row order", () => {
  for (const [name, hex] of Object.entries(saves)) {
    const { end } = all.get(name)
    assert.equal(verifyListCounterDocument(hex, end), undefined, name)
    // Given these products' change order, the controls' carrier is the same file.
    const sorted = end.toSorted((a, b) => a.start - b.start || (a.actor < b.actor ? -1 : 1))
    assert.equal(encode(build(sorted, orders[name])), hex, name)
  }
  assert.deepEqual([...all.keys()], Object.keys(orders))
  for (const [name, { end }] of all) {
    const doc = build(end, orders[name])
    verifyListCounterDocument(encode(doc), end)
    // Any two neighboring rows exchanged are out of order, visible or not.
    for (let i = 1; i < doc.ops.length; i++) {
      const ops = doc.ops.with(i, doc.ops[i - 1]).with(i - 1, doc.ops[i])
      assert.throws(() => verifyListCounterDocument(encode({ ...doc, ops }), end), { kind: "invalid", message: /^expected / }, `${name} ${i}`)
    }
    // No other scheduled history accepts this file.
    for (const [other, { end: wrong }] of all) if (other !== name) {
      assert.throws(() => verifyListCounterDocument(encode(doc), wrong), { kind: "invalid" }, `${name} as ${other}`)
    }
  }
  // The seed changes one key and its operands, never the shape.
  for (let seed = 0; seed < 10; seed++) {
    const { end } = histories(seed).get(`seeded-${seed}`)
    verifyListCounterDocument(encode(build(end, orders["seeded-42"])), end)
    assert.throws(() => verifyListCounterDocument(encode(build(end, orders["seeded-42"])), all.get("seeded-42").end), { kind: "invalid" })
  }
})

test("a slot's puts and increments share one order by numeric counter, then actor bytes, before its child slots", () => {
  // The slot is 8@aa and the child after it 9@aa. Text order would put 10 first.
  const base = author(listCounterEdit(made, "aa", ins(0, counter(7)), 8), "aa", ins(1, t))
  const branch = (actor, edit, start) => listCounterEdit(base, actor, edit, start).at(-1)
  const history = [...base, branch("0100", inc(0, 1), 11), branch("bb00", put(0, counter(6)), 10), branch("bb", inc(0, 2), 10),
    branch("0200", put(0, int(7)), 10), branch("0300", del(0), 10)]
  const doc = build(history, "1@aa 8@aa 10@0200 10@bb 10@bb00 11@0100 9@aa")
  verifyListCounterDocument(encode(doc), history)
  for (const order of [
    "1@aa 8@aa 10@0200 10@bb00 10@bb 11@0100 9@aa", // puts before increments
    "1@aa 8@aa 10@bb 11@0100 10@0200 10@bb00 9@aa", // increments before puts
    "1@aa 8@aa 11@0100 10@0200 10@bb 10@bb00 9@aa",
    "1@aa 8@aa 10@bb 10@0200 10@bb00 11@0100 9@aa", // by actor length
    "1@aa 8@aa 9@aa 10@0200 10@bb 10@bb00 11@0100", // updates after every insertion
    "1@aa 9@aa 8@aa 10@0200 10@bb 10@bb00 11@0100",
  ]) assert.throws(() => verifyListCounterDocument(encode(build(history, order)), history), { kind: "invalid", message: /^expected / }, order)

  // Increments, replacements and the delete all follow the base, in ID order.
  const links = [[1, 10], [2, 10], [4, 10], [5, 10], [0, 11]]
  assert.deepEqual(doc.ops[1].links, links)
  for (let a = 0; a < links.length; a++) for (let b = 0; b < a; b++) {
    doc.ops[1].links = links.with(a, links[b]).with(b, links[a])
    assert.throws(() => verifyListCounterDocument(encode(doc), history), { kind: "invalid", message: /successor order for 8@aa/ })
  }
})

test("signed operands of insertions, puts and increments have exactly one shortest encoding", () => {
  for (const [value, hex, longer] of [
    [0, "00", "8000"], [1, "01", "8100"], [63, "3f", "bf00"], [64, "c000", "c08000"], [-1, "7f", "ff7f"],
    [-64, "40", "c07f"], [-65, "bf7f", "bfff7f"], [8191, "ff3f", "ffbf00"], [-8193, "ffbf7f", "ffbfff7f"],
    [2147483647, "ffffffff07", "ffffffff8700"], [-2147483648, "8080808078", "80808080f87f"],
  ]) for (const [edits, row, type] of [
    [[ins(0, counter(value))], 1, 8],
    [[ins(0, int(value))], 1, 4],
    [[ins(0, n), put(0, counter(value))], 2, 8],
    [[ins(0, n), put(0, int(value))], 2, 4],
    [[ins(0, counter(5)), inc(0, value)], 2, 4],
  ]) {
    const history = author(made, "aa", ...edits)
    const doc = build(history, row === 1 ? "1@aa 2@aa" : "1@aa 2@aa 3@aa"), op = doc.ops[row], size = hex.length / 2
    Object.assign(op, { meta: size * 16 + type, value: hex })
    verifyListCounterDocument(encode(doc), history)
    const check = (fields, message) => {
      const ops = doc.ops.with(row, { ...op, ...fields })
      assert.throws(() => verifyListCounterDocument(encode({ ...doc, ops }), history), { kind: "invalid", message }, `${value} ${row} ${type}`)
    }
    check({ meta: (size + 1) * 16 + type, value: longer }, /assignment/)
    check({ value: longer }, /wrong value|extra value/)
    check({ value: (Number.parseInt(hex.slice(0, 2), 16) ^ 1).toString(16).padStart(2, "0") + hex.slice(2) }, /wrong value/)
    check({ value: hex.slice(2) }, /wrong value/)
    // An unsigned integer, the other signed type and a timestamp.
    for (const wrong of [3, 12 - type, 9]) check({ meta: size * 16 + wrong }, /assignment/)
  }
})

test("histories without integers have no value column", () => {
  const plain = author(made, "aa", ins(0, n), ins(0, t), put(1, f), del(0))
  const erased = author(made, "aa", ins(0, counter(0)), del(0))
  for (const [history, order, raw] of [
    [made, "1@aa", null], [plain, "1@aa 3@aa 2@aa 4@aa", null], [erased, "1@aa 2@aa", "00"],
  ]) {
    const doc = build(history, order)
    doc.edit = columns => {
      assert.equal(columns.find(c => c[0] === 0x57)[1]?.toString("hex") ?? null, raw)
      return columns
    }
    verifyListCounterDocument(encode(doc), history)
    doc.edit = replace(0x57, [])
    assert.throws(() => verifyListCounterDocument(encode(doc), history), { kind: "invalid", message: /empty value column/ })
    doc.edit = replace(0x57, [0, 0])
    assert.throws(() => verifyListCounterDocument(encode(doc), history), { kind: "invalid", message: /extra value data/ })
  }
  const empty = { actors: [], changes: [], ops: [], heads: [], editChanges: () => [], edit: () => [] }
  verifyListCounterDocument(encode(empty), [])
  empty.edit = () => [[0x57, Buffer.from([1])]]
  assert.throws(() => verifyListCounterDocument(encode(empty), []), { kind: "invalid", message: /missing column/ })
})

test("sibling changes, dependency groups, head indices and RLE may vary", () => {
  // The next edit and the late one, which never saw it, are the two tips.
  const { joined, end } = all.get("partial-late")
  const order = "1@aa 4@bb00 2@aa 4@bb 5@bb 5@bb00 6@bb 6@bb00 3@aa"
  const permuted = [...joined.slice(0, 3), ...joined.slice(3).filter(tx => tx.actor === "bb00"), ...joined.filter(tx => tx.actor === "bb")]
  for (const history of [joined, permuted]) {
    const doc = build(history, order)
    assert.equal(doc.heads.length, 2)
    verifyListCounterDocument(encode(doc), joined)
    verifyListCounterDocument(encode({ ...doc, index: [] }), joined)
    assert.throws(() => verifyListCounterDocument(encode({ ...doc, index: doc.index.toReversed() }), joined), /head index/)
    assert.throws(() => verifyListCounterDocument(encode({ ...doc, heads: doc.heads.slice(1), index: [] }), joined), /head-hash/)
  }
  const doc = build(end, orders["partial-late"])
  doc.changes.find(c => c.deps.length === 2).deps.reverse()
  const actions = doc.ops.map(op => op.action)
  doc.edit = replace(0x42, [128 - actions.length, ...actions])
  verifyListCounterDocument(encode(doc), end)
})

// Rows of zero-once: list, 2@aa deleted, slot 3@aa with puts counter 3, int 3,
// counter 3 and then 7@bb +0, slot 4@aa with 8@bb, 9@bb00 and 10@bc int 5.
// Actors: aa, ab, ac, bb, bb00, bc.
// Of partial-late: list, 4@bb00, slot 2@aa with counter 0, +1, counter 10, +5,
// +2 and counter 6, then its children 8@bc and 3@aa. Actors: aa, bb, bb00, bc.
// Of emptied-slot: list, slot 2@aa with counter 0, null and +0, all gone, and
// its children 6@bb (7@bb00 null), 8@bc counter 0 (9@bc +1) and 3@aa.
test("rechecksummed saves cannot move increments, fold totals or forge types, links and history", () => {
  for (const [name, reason, mutate] of [
    // An increment belongs to its slot, whichever put it adds to.
    ["zero-once", /wrong element for 7@bb/, d => { d.ops[6].elem = [0, 5] }],
    ["zero-once", /wrong element for 7@bb/, d => { d.ops[6].elem = [2, 5] }],
    ["zero-once", /wrong element for 7@bb/, d => { d.ops[6].elem = [0, 4] }],
    ["zero-once", /wrong element for 7@bb/, d => { d.ops[6].elem = [0, 2] }],
    ["zero-once", /wrong element for 7@bb/, d => { d.ops[6].elem = [null, 0] }],
    ["zero-once", /wrong element for 7@bb/, d => { d.ops[6].elem = null }],
    ["zero-once", /wrong element for 8@bb/, d => { d.ops[8].elem = [0, 3] }], // the edit after it reaches one slot early
    ["zero-once", /wrong element for 4@aa/, d => { d.ops[7].elem = [2, 5] }],
    ["emptied-slot", /wrong element for 6@bb/, d => { d.ops[5].elem = [null, 0] }], // not the emptied slot
    ["zero-once", /partial element/, d => { d.ops[6].elem = [null, 3] }],
    ["zero-once", /element actor/, d => { d.ops[6].elem = [6, 3] }],
    ["zero-once", /insert flag for 7@bb/, d => { d.ops[6].insert = true }],
    ["zero-once", /insert flag for 4@aa/, d => { d.ops[7].insert = false }],
    ["zero-once", /wrong object for 7@bb/, d => { d.ops[6].obj = null }],
    ["zero-once", /wrong object for 7@bb/, d => { d.ops[6].obj = [0, 3] }],
    ["zero-once", /wrong key for 7@bb/, d => { d.ops[6].key = "a/~" }],
    ["zero-once", /wrong key for 1@aa/, d => { d.ops[0].key = "a" }],
    // A whole increment in the next slot, or a slot moved in front of it.
    ["zero-once", /expected inc 7@bb/, d => { d.ops.splice(7, 0, d.ops.splice(6, 1)[0]) }],
    ["zero-once", /expected put 5@aa/, d => { d.ops.splice(3, 0, d.ops.splice(6, 1)[0]) }],
    ["zero-once", /operation actor/, d => { d.ops[6].id = [6, 7] }],
    // The same visible total, without the history that later merges need.
    ["partial-late", /wrong value for 4@bb/, d => { d.ops[3].value = "01"; d.ops[4].value = "00" }],
    ["partial-late", /wrong value for 5@bb00/, d => { d.ops[5].value = "0c"; d.ops[7].value = "00" }],
    ["emptied-slot", /wrong value for 8@bc/, d => { d.ops[7].value = "01"; d.ops[8].value = "00" }],
    ["emptied-slot", /operation count/, d => { d.ops[7].value = "01"; d.ops[7].links = []; d.ops.splice(8, 1) }],
    ["zero-once", /operation count/, d => { d.ops.splice(6, 1) }], // +0 changes no total
    ["emptied-slot", /operation count/, d => { d.ops.splice(4, 1) }], // nor does one in an emptied slot
    ["zero-once", /operation count/, d => { d.ops.splice(6, 0, d.ops[6]) }],
    ["zero-once", /operation count/, d => { d.ops.splice(6, 0, { ...d.ops[6], id: [3, 6], action: 3, meta: 0, value: "", links: [] }) }],
    ["zero-once", /assignment for 5@ab/, d => { d.ops[4].meta = 24 }], // integer as an equal counter
    ["zero-once", /assignment for 5@ac/, d => { d.ops[5].meta = 20 }], // counter as an equal integer
    ["zero-once", /assignment for 7@bb/, d => { d.ops[6].meta = 24 }], // delta tagged as a counter
    ["zero-once", /assignment for 7@bb/, d => { d.ops[6].action = 1 }],
    ["zero-once", /assignment for 5@ac/, d => { d.ops[5].action = 5 }],
    ["emptied-slot", /assignment for 8@bc/, d => { d.ops[7].action = 5 }], // an insertion that increments
    ["zero-once", /assignment for 7@bb/, d => { d.ops[6].meta = 4; d.ops[6].value = "" }], // omitted zero
    ["zero-once", /assignment for 2@aa/, d => { d.ops[1].meta = 18; d.ops[1].value = "01" }], // true with a payload
    ["zero-once", /assignment for 1@aa/, d => { d.ops[0].action = 0 }],
    // Payloads follow physical rows, not operation or change order.
    ["partial-late", /wrong value for 5@bb/, d => { [d.ops[4].value, d.ops[5].value] = [d.ops[5].value, d.ops[4].value] }],
    ["partial-late", /wrong value for 6@bb/, d => { [d.ops[6].value, d.ops[7].value] = [d.ops[7].value, d.ops[6].value] }],
    ["partial-late", /wrong value for 7@bb00/, d => { d.ops[8].value = "" }],
    ["partial-late", /extra value/, d => { d.ops[8].value = "0600" }],
    ["partial-late", /extra value/, d => { d.ops[10].value = "00" }], // bytes of a Boolean
    // One increment names every counter it adds to and every value it removes.
    ["zero-once", /successor count for 5@aa/, d => { d.ops[3].links.pop() }],
    ["zero-once", /successor count for 5@ab/, d => { d.ops[4].links.pop() }], // the integer comes back
    ["zero-once", /successor count for 5@ac/, d => { d.ops[5].links.pop() }],
    ["zero-once", /successor count for 3@aa/, d => { d.ops[2].links.push([3, 7]) }], // the slot it names, not a value it saw
    ["zero-once", /successor count for 7@bb/, d => { d.ops[6].links = [[4, 9]] }], // increments have no successors
    ["partial-late", /successor count for 4@bb/, d => { d.ops[3].links.splice(2, 0, [2, 6]) }], // never seen by the late increment
    ["partial-late", /successor count for 5@bb00/, d => { d.ops[5].links.splice(1, 1) }],
    ["partial-late", /wrong successors for 4@bb/, d => { d.ops[3].links[1] = [2, 6] }],
    ["partial-late", /wrong successors for 4@bb/, d => { d.ops[3].links = [[1, 5], [1, 5], [2, 7]] }], // counted twice
    ["emptied-slot", /wrong successors for 4@ab/, d => { d.ops[3].links = [[3, 5]] }], // the delete instead
    ["partial-late", /successor order for 4@bb/, d => { d.ops[3].links.reverse() }],
    ["partial-late", /successor order for 5@bb00/, d => { const l = d.ops[5].links; [l[0], l[1]] = [l[1], l[0]] }],
    ["zero-once", /successor actor/, d => { d.ops[9].links = [[6, 10]] }],
    ["zero-once", /list-counter actors/, d => { d.actors.push("dd") }],
    ["zero-once", /change count/, d => { d.changes.push({ actor: 5, seq: 2, maxOp: 11, deps: [12] }) }],
    ["zero-once", /duplicate/, d => { d.changes[8].seq = 1 }],
    ["zero-once", /maximum for 7@bb/, d => { d.changes[8].maxOp = 6 }],
    ["zero-once", /wrong dependencies for 7@bb/, d => { d.changes[8].deps = [6] }],
    ["zero-once", /out-of-order/, d => { d.changes[7].deps = [8] }],
    ["zero-once", /head index/, d => { d.index = [11] }],
    ["zero-once", /head-hash/, d => { d.heads = [all.get("zero-once").end.at(-2).hash] }],
  ]) {
    const { end } = all.get(name), doc = build(end, orders[name])
    mutate(doc)
    assert.throws(() => verifyListCounterDocument(encode(doc), end), { kind: "invalid", message: reason }, String(mutate))
  }
})

test("missing, empty, repeated, compressed and misplaced columns are refused", () => {
  const { end } = all.get("partial-late"), rows = orders["partial-late"].split(" ").length
  const raw = [0, 1, 10, 5, 2, 6]
  const rename = (from, to) => columns => columns.map(([spec, data]) => [spec === from ? to : spec, data])
  for (const [edit, message, kind = "invalid"] of [
    [replace(0x57, null), /wrong value for 4@bb/],
    [replace(0x57, []), /empty value column/],
    [replace(0x57, raw.slice(0, -1)), /wrong value for 7@bb00/],
    [replace(0x57, [...raw, 0]), /extra value data/],
    [replace(0x57, [0, 10, 1, 2, 5, 6]), /wrong value for 5@bb/], // in change order
    [columns => columns.flatMap(c => c[0] === 0x57 ? [c, c] : [c]), /column-unique/],
    [columns => [...columns.filter(c => c[0] !== 0x57), [0x57, Buffer.from(raw)]], /column-order/],
    [rename(0x57, 0x5f), /compressed column/, "unsupported"],
    [rename(0x13, 0x1b), /compressed column/, "unsupported"],
    [columns => [...columns, [0x91, Buffer.from([0, rows])]], /column 0x91$/, "unsupported"],
    [replace(0x01, null), /missing column 0x1$/],
    [replace(0x02, null), /missing column 0x2$/],
    [replace(0x11, null), /partial element/],
    [replace(0x13, null), /missing column 0x13$/],
    [replace(0x15, null), /missing column 0x15$/],
    [replace(0x34, null), /omitted column 0x34/, "unsupported"],
    [replace(0x56, null), /missing column 0x56/],
    [replace(0x80, null), /missing column 0x80/],
    [replace(0x13, [0, rows]), /all-null/],
    [replace(0x42, [0, rows]), /null run/],
    [replace(0x56, [0, rows]), /null run/],
    [replace(0x34, [rows + 1]), /equal-length/],
  ]) {
    const doc = { ...build(end, orders["partial-late"]), edit }
    assert.throws(() => verifyListCounterDocument(encode(doc), end), { kind, message }, String(message))
  }
  const doc = { ...build(end, orders["partial-late"]), extraChanges: [[0x57, Buffer.from([1])]] }
  assert.throws(() => verifyListCounterDocument(encode(doc), end), { kind: "unsupported", message: /column 0x57/ })
})

test("the older profiles still refuse list counters, and this one refuses root registers", () => {
  for (const [name, { end }] of all) {
    const hex = encode(build(end, orders[name]))
    for (const check of [reconstructDocument, verifyRegisterDocument, verifyCounterDocument]) {
      assert.throws(() => check(hex, end), { kind: "unsupported", message: /column 0x1$/ }, name)
    }
    assert.throws(() => verifyMapDocument(hex, end), { kind: "unsupported", message: /column 0x11$/ }, name)
    // Without increments the list witness reaches the file, and refuses its values.
    const scheduled = end.filter(tx => tx.action !== "inc")
    assert.throws(() => verifyListDocument(hex, scheduled), { kind: "unsupported", message: /column 0x57/ }, name)
  }
  // An increment has no row in the plain list profile. Scheduling one there is
  // a fault in the schedule, even for a file that omits its value column.
  const counted = author(made, "aa", ins(0, counter(0)), inc(0, 0))
  const bare = { ...build(counted, "1@aa 2@aa 3@aa"), edit: replace(0x57, null) }
  assert.throws(() => verifyListDocument(encode(bare), counted), e => /one tree/.test(e.message) && !e.kind)

  // Null and Boolean lists fit both list layouts, with the same strictness.
  const plain = listEdit(listEdit([], "aa", ["put", ["l"], { list: [] }]), "aa", ins(0, n))
  const history = [...plain, ...["bb", "cc"].map(actor => listEdit(plain, actor, put(0, t)).at(-1))]
  const doc = build(history, "1@aa 2@aa 3@bb 3@cc")
  for (const check of [verifyListDocument, verifyListCounterDocument]) {
    check(encode(doc), history)
    const ops = doc.ops.with(1, { ...doc.ops[1], links: doc.ops[1].links.toReversed() })
    assert.throws(() => check(encode({ ...doc, ops }), history), { kind: "invalid", message: /successor order/ })
  }

  const register = counterEdit([], "aa", ["put", ["l"], counter(0)])
  const root = { heads: [register[0].hash], changes: [{ seq: 1, maxOp: 1 }], ops: [{ key: "l", id: [0, 1], action: 1, meta: 24, value: "00" }] }
  verifyCounterDocument(encode(root), register)
  assert.throws(() => verifyListCounterDocument(encode(root), made), { kind: "invalid", message: /assignment for 1@aa/ })
})

test("damaged files are input errors, and faults in the schedule are not", () => {
  const { end } = all.get("wide-total"), hex = saves["wide-total"]
  for (const data of [null, hex.slice(1), hex.toUpperCase(), hex + hex, hex.slice(0, -2), hex.slice(0, -2) + "00"]) {
    assert.throws(() => verifyListCounterDocument(data, end), { kind: "invalid" })
  }
  // An increment that names a put instead of its slot has no place in the tree.
  for (const elem of ["4@bb", "9@aa", undefined]) {
    const broken = end.map(tx => tx.action === "inc" ? { ...tx, elem } : tx)
    assert.throws(() => verifyListCounterDocument(hex, broken), e => /one tree/.test(e.message) && !e.kind)
  }
  // An unknown type must not pass as false, nor blame the file.
  const one = author(made, "aa", ins(0, f))
  for (const value of [{ uint: "1" }, { str: "1" }, {}, null]) {
    assert.throws(() => verifyListCounterDocument(encode(build(one, "1@aa 2@aa")), [made[0], { ...one[1], value }]), e => !e.kind)
  }
  const bug = Error("internal")
  const broken = new Proxy(end, { get() { throw bug } })
  assert.throws(() => verifyListCounterDocument(hex, broken), e => e === bug && !e.kind)
})
