import { test } from "node:test"
import assert from "node:assert/strict"
import { chunk, documentBody, sleb } from "../runner/format.js"
import { counterVectors } from "../runner/counter-changes.js"
import { counterCut, counterEdit } from "../runner/counter-model.js"
import { listEdit } from "../runner/list-model.js"
import { mapEdit } from "../runner/map-model.js"
import { reconstructDocument } from "../runner/read-reconstruction.js"
import {
  verifyCounterDocument, verifyListDocument, verifyMapDocument, verifyRegisterDocument,
} from "../runner/register-document-witness.js"

const n = { null: null }, t = { bool: true }, f = { bool: false }
const int = i => ({ int: String(i) }), counter = i => ({ counter: String(i) })
const put = (value, key = "n") => ["put", [key], value], inc = (delta, key = "n") => ["inc", [key], String(delta)]
const del = ["del", ["n"]]
const author = (history, actor, ...edits) => edits.reduce((h, edit) => counterEdit(h, actor, edit), history)
const id = tx => `${tx.start}@${tx.actor}`
const encode = ({ changes, ops, ...options }) => chunk(0, documentBody(changes, ops, options)).toString("hex")
const replace = (spec, bytes) => columns => columns.map(c => c[0] === spec ? [spec, bytes && Buffer.from(bytes)] : c)

// The caller states the physical row order. Bytes here are only a carrier: the
// pinned saves and literal payloads below do not come from this writer.
function build(history, order) {
  const actors = [...new Set(history.map(tx => tx.actor))].sort()
  const ref = tx => [actors.indexOf(tx.actor), tx.start]
  const at = hash => history.findIndex(tx => tx.hash === hash)
  const changes = history.map(tx => ({ actor: actors.indexOf(tx.actor), seq: tx.seq, maxOp: tx.start, deps: tx.deps.map(at) }))
  const ops = order.split(" ").filter(Boolean).map(name => {
    const tx = history.find(tx => id(tx) === name), value = tx.action === "inc" ? int(tx.delta) : tx.value
    const bytes = sleb(value.int ?? value.counter ?? 0)
    return {
      id: ref(tx), key: tx.key, action: tx.action === "inc" ? 5 : 1,
      meta: value.int ? bytes.length * 16 + 4 : value.counter ? bytes.length * 16 + 8 : [null, false, true].indexOf(value.bool ?? null),
      value: value.int || value.counter ? bytes.toString("hex") : "",
      links: history.filter(s => s.pred.includes(name)).map(ref).sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    }
  })
  const { heads } = counterCut(history).observation
  return { actors, changes, ops, heads, index: heads.map(at) }
}

const histories = new Map(counterVectors(42).map(v => {
  const left = author(v.base, "bb", ...v.left), right = author(v.base, v.rightActor, ...v.right)
  const late = author(right, v.rightActor, v.late).at(-1)
  const joined = [...author([...left, ...right.slice(v.base.length)], "bb", v.next), late]
  return [v.id, { joined, end: author(author(joined, v.rightActor, v.last), "bc", v.fresh) }]
}))

// Operation rows and whole files observed in saves by the public APIs of Rust
// 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381), from these synthetic histories.
const orders = {
  "sum-reset": "1@aa 2@bb 2@bb00 3@bb00 4@bb00 5@bc",
  "shared-three": "1@aa 2@aa 2@ab 2@ac 3@bb 3@bb00 4@bb 4@bb00 6@bc",
  "partial-counters": "1@aa 2@bb 2@bb00 3@bb 3@bb00 4@bb 5@bb00",
  "null-over-counter": "1@aa 4@bb00 2@bb 2@bb00 3@bb 3@bb00 5@bc",
  "overwritten": "1@aa 2@bb 2@bb00 3@bb00 4@bb00 5@bc",
  "revealed": "1@aa 2@bb 2@bb00 3@bb 4@bb 4@bb00 6@bc",
  "vanishing": "1@aa 2@aa 2@ab 3@bb 4@bb00 5@bc",
  "mixed-zero": "1@aa 2@bb 2@bb00 3@bb 3@bb00 4@bb 5@bb00 6@bc",
  "typed": "1@aa 2@bb 2@bb00 3@bb 3@bb00 4@bb00 5@bc",
  "delete-both": "8@aa 9@bb 9@bb00 10@bb 10@bb00 12@bb00 13@bc",
  "wide": "1@aa 2@bb 2@bb00 3@bb 3@bb00 4@bb00 5@bc",
  "seeded-42": "1@aa 2@bb 2@bb00 3@bb 3@bb00 4@bb 5@bb00 6@bc",
}
const saves = {
  "mixed-zero": "856f4a83d1025e8700cf010401aa01bb02bb0001bc017297e3869b4c996c87f11bacb9b46e831b2bb611dbc81898356948f752f9d009070109030a130823024008430956020a15092109230834014206560a570680010a8101098301087800010201020102037f0102007b010001007e02017d000100030108007f00040102027f01020003017e7f02020108077f046261736507016e78000102010201020302017d00010003010805017d0501057c0002141802147e18140303040003017e000102027c010001007e0102020102027f03790300010001000107",
  "delete-both": "856f4a835ff2c87a00c8010401aa01bb02bb0001bc01a4d63bcee9b87ee90a4ae29d9030834674bc9d304e43540182817bb3c2abdeab070109030a130823024008430a56020a15092109230834014206560957058001088101078301067800010201020102037f0102007b010001007e7b0801000100030108007f00040102027f01020002017b0001027f0208077f046261736506016e7c0001020102027f0379080100010002010704017d0501057e000202187d141814020101040179000102010001007e010202017f037b0a0001000207",
  "wide": "856f4a83e737c8f500d4010401aa01bb02bb0001bc0179763ffc80f4916b2d0322f8753223f39d2a945d67b6a1c8a54afca19a6a5b6e0701090309130823024009430956020a150321092308340142045606571f8001048101088301077c0001020102027f037f0102007c0100017e02017d000100020107007f0002017c02010201020002017c00027f02070707016e7c0001020102027f0302017d0001000201077f0106057d5854140454808080807880808080787fffffffff07ffffffff07ffffffff07ffffffff077f0606007d01020102027f037c02000100020106",
}

test("saves by both pinned products, and every scheduled history in observed row order", () => {
  for (const [name, hex] of Object.entries(saves)) {
    const { end } = histories.get(name)
    assert.equal(verifyCounterDocument(hex, end), undefined, name)
    // Given these products' change order, the controls' carrier is the same file.
    const sorted = end.toSorted((a, b) => a.start - b.start || (a.actor < b.actor ? -1 : 1))
    assert.equal(encode(build(sorted, orders[name])), hex, name)
  }
  assert.deepEqual([...histories.keys()], Object.keys(orders))
  for (const [name, { end }] of histories) {
    const doc = build(end, orders[name])
    verifyCounterDocument(encode(doc), end)
    for (let i = 1; i < doc.ops.length; i++) {
      const ops = doc.ops.with(i, doc.ops[i - 1]).with(i - 1, doc.ops[i])
      assert.throws(() => verifyCounterDocument(encode({ ...doc, ops }), end), { kind: "invalid", message: /^expected / }, `${name} ${i}`)
    }
    // No other scheduled history accepts this file.
    for (const [other, { end: wrong }] of histories) if (other !== name) {
      assert.throws(() => verifyCounterDocument(encode(doc), wrong), { kind: "invalid" }, `${name} as ${other}`)
    }
  }
})

test("histories without integers have no value column, and an empty one is not absent", () => {
  const plain = author([], "aa", put(n), put(f), put(t), del)
  const erased = author([], "aa", put(counter(0)), del)
  for (const [history, order, raw] of [[[], "", null], [plain, "1@aa 2@aa 3@aa", null], [erased, "1@aa", "00"]]) {
    const doc = build(history, order)
    doc.edit = columns => {
      assert.equal(columns.find(c => c[0] === 0x57)[1]?.toString("hex") ?? null, raw)
      return history.length ? columns : []
    }
    if (!history.length) doc.editChanges = () => []
    verifyCounterDocument(encode(doc), history)
    if (!history.length) continue
    doc.edit = replace(0x57, [])
    assert.throws(() => verifyCounterDocument(encode(doc), history), { kind: "invalid", message: /empty value column/ })
    doc.edit = replace(0x57, [0, 0])
    assert.throws(() => verifyCounterDocument(encode(doc), history), { kind: "invalid", message: /extra value data/ })
  }
  // Values without rows cannot hide in an empty document.
  const doc = { actors: [], changes: [], ops: [], heads: [], editChanges: () => [], edit: () => [[0x57, Buffer.from([1])]] }
  assert.throws(() => verifyCounterDocument(encode(doc), []), { kind: "invalid", message: /missing column/ })
})

test("signed operands have exactly one shortest encoding, for counters, integers and increments", () => {
  for (const [value, hex, longer] of [
    [0, "00", "8000"], [1, "01", "8100"], [63, "3f", "bf00"], [64, "c000", "c08000"], [-1, "7f", "ff7f"],
    [-64, "40", "c07f"], [-65, "bf7f", "bfff7f"], [8191, "ff3f", "ffbf00"], [8192, "80c000", "80c08000"],
    [-8192, "8040", "80c07f"], [-8193, "ffbf7f", "ffbfff7f"],
    [2147483647, "ffffffff07", "ffffffff8700"], [-2147483648, "8080808078", "80808080f87f"],
  ]) for (const [history, order, row, type] of [
    [author([], "aa", put(counter(value))), "1@aa", 0, 8],
    [author([], "aa", put(int(value))), "1@aa", 0, 4],
    [author([], "aa", put(counter(5)), inc(value)), "1@aa 2@aa", 1, 4],
  ]) {
    const doc = build(history, order), op = doc.ops[row], size = hex.length / 2
    Object.assign(op, { meta: size * 16 + type, value: hex })
    verifyCounterDocument(encode(doc), history)
    const check = (fields, message) => {
      const ops = doc.ops.with(row, { ...op, ...fields })
      assert.throws(() => verifyCounterDocument(encode({ ...doc, ops }), history), { kind: "invalid", message }, `${value} ${type}`)
    }
    check({ meta: (size + 1) * 16 + type, value: longer }, /assignment/)
    check({ value: longer }, /wrong value|extra value/)
    check({ value: (Number.parseInt(hex.slice(0, 2), 16) ^ 1).toString(16).padStart(2, "0") + hex.slice(2) }, /wrong value/)
    check({ value: hex.slice(2) }, /wrong value/)
    // An unsigned integer, the other signed type and a timestamp.
    for (const wrong of [3, 12 - type, 9]) check({ meta: size * 16 + wrong }, /assignment/)
  }
})

test("keys sort as UTF-8 and IDs by numeric counter then actor bytes, increments among assignments", () => {
  const keys = ["a", "\ue000", "\u{1f4a1}", "\ufeffn", "__proto__"]
  const base = counterEdit([], "bb", put(counter(1), keys[2]), 8)
  const shared = author(base, "bb", ...[1, 0, 4, 3].map(i => put(counter(i), keys[i])))
  const branch = (actor, edit) => counterEdit(shared, actor, edit).at(-1)
  const history = [...shared, branch("bb00", inc(2, keys[2])), branch("0100", inc(3, keys[2])), branch("bb", put(n, keys[1]))]
  const order = "11@bb 10@bb 9@bb 13@bb 12@bb 8@bb 13@0100 13@bb00"
  assert.deepEqual(order.split(" ").map(name => history.find(tx => id(tx) === name).key), [4, 0, 1, 1, 3, 2, 2, 2].map(i => keys[i]))
  const doc = build(history, order)
  verifyCounterDocument(encode(doc), history)
  for (let i = 1; i < doc.ops.length; i++) {
    const ops = doc.ops.with(i, doc.ops[i - 1]).with(i - 1, doc.ops[i])
    assert.throws(() => verifyCounterDocument(encode({ ...doc, ops }), history), { kind: "invalid", message: /^expected / }, String(i))
  }
})

test("increments, a replacement and a delete of one counter appear as successors in ID order", () => {
  const base = counterEdit([], "aa", put(counter(7)), 8)
  const branch = (actor, edit, start) => counterEdit(base, actor, edit, start).at(-1)
  // Neither text order (10 before 9) nor actor length (0100 after bb) applies.
  const history = [...base, branch("0100", inc(1), 10), branch("bb00", del, 9), branch("bb", put(int(7)), 9), branch("0200", inc(0), 9)]
  const doc = build(history, "8@aa 9@0200 9@bb 10@0100")
  const links = [[1, 9], [3, 9], [4, 9], [0, 10]]
  assert.deepEqual(doc.ops[0].links, links)
  verifyCounterDocument(encode(doc), history)
  for (let a = 0; a < 4; a++) for (let b = 0; b < a; b++) {
    doc.ops[0].links = links.with(a, links[b]).with(b, links[a])
    assert.throws(() => verifyCounterDocument(encode(doc), history), { kind: "invalid", message: /successor order for 8@aa/ })
  }
})

test("sibling changes, dependency groups, head indices and RLE may vary", () => {
  const { joined, end } = histories.get("mixed-zero")
  // The zero increment and the late integer are the two tips.
  const order = "1@aa 2@bb 2@bb00 3@bb 3@bb00 4@bb"
  const permuted = [joined[0], ...joined.filter(tx => tx.actor === "bb00"), ...joined.filter(tx => tx.actor === "bb")]
  for (const history of [joined, permuted]) {
    const doc = build(history, order)
    assert.equal(doc.heads.length, 2)
    verifyCounterDocument(encode(doc), joined)
    verifyCounterDocument(encode({ ...doc, index: [] }), joined)
    assert.throws(() => verifyCounterDocument(encode({ ...doc, index: doc.index.toReversed() }), joined), /head index/)
    assert.throws(() => verifyCounterDocument(encode({ ...doc, heads: doc.heads.slice(1), index: [] }), joined), /head-hash/)
  }
  const doc = build(end, orders["mixed-zero"])
  doc.changes.find(c => c.deps.length === 2).deps.reverse()
  doc.edit = replace(0x42, [0x78, 1, 1, 1, 1, 1, 5, 1, 5])
  verifyCounterDocument(encode(doc), end)
})

// Rows of mixed-zero: base null, 2@bb true, 2@bb00 int 3, 3@bb counter 3,
// 3@bb00 int 4, 4@bb +0, 5@bb00 counter 3, 6@bc +1. Of delete-both: base null,
// 9@bb true, 9@bb00 counter 2, 10@bb counter 1, 10@bb00 +1, 12@bb00 counter 4,
// 13@bc +1, with 11@bb deleting both middle counters. Actors: aa, bb, bb00, bc.
test("rechecksummed saves cannot fold totals, lose increments or forge types, links and history", () => {
  for (const [name, reason, mutate] of [
    // The same visible total, without the history that later merges need.
    ["mixed-zero", /wrong value/, d => { d.ops[6].value = "04"; d.ops[7].value = "00" }],
    ["mixed-zero", /operation count/, d => { d.ops[6].value = "04"; d.ops[6].links = []; d.ops.pop() }],
    ["mixed-zero", /operation count/, d => { d.ops.splice(5, 1) }], // +0 changes no total
    ["mixed-zero", /operation count/, d => { d.ops.push({ ...d.ops[7], id: [3, 7] }) }],
    ["mixed-zero", /expected put 2@bb/, d => { d.ops.splice(1, 0, d.ops.splice(5, 1)[0]) }],
    ["mixed-zero", /assignment/, d => { d.ops[2].meta = 24 }], // integer as an equal counter
    ["mixed-zero", /assignment/, d => { d.ops[3].meta = 20 }], // counter as an equal integer
    ["mixed-zero", /assignment/, d => { d.ops[5].meta = 24 }], // delta tagged as a counter
    ["mixed-zero", /assignment/, d => { d.ops[5].action = 1 }],
    ["mixed-zero", /assignment/, d => { d.ops[6].action = 5 }],
    ["mixed-zero", /assignment/, d => { d.ops[0].action = 0 }],
    ["mixed-zero", /assignment/, d => { d.ops[0].meta = 1 }],
    ["mixed-zero", /assignment/, d => { d.ops[1].meta = 1 }],
    ["mixed-zero", /assignment/, d => { d.ops[5].meta = 4; d.ops[5].value = "" }], // omitted zero
    ["mixed-zero", /assignment/, d => { d.ops[1].meta = 18; d.ops[1].value = "01" }], // true with a payload
    ["mixed-zero", /wrong value/, d => { [d.ops[3].value, d.ops[4].value] = [d.ops[4].value, d.ops[3].value] }],
    ["mixed-zero", /wrong value/, d => { d.ops[7].value = "7f" }],
    ["mixed-zero", /wrong value/, d => { d.ops[7].value = "" }],
    ["mixed-zero", /extra value/, d => { d.ops[7].value = "0100" }],
    ["mixed-zero", /wrong key/, d => { d.ops[7].key = "o" }],
    ["mixed-zero", /wrong key/, d => { d.ops[0].key = "bas\u00e9" }],
    ["mixed-zero", /expected inc/, d => { d.ops[7].id = [2, 6] }],
    ["mixed-zero", /expected inc/, d => { d.ops[7].id = [3, 7] }],
    ["mixed-zero", /operation actor/, d => { d.ops[7].id = [4, 6] }],
    ["mixed-zero", /successor count for 3@bb/, d => { d.ops[3].links.shift() }], // increment lost by one contender
    ["mixed-zero", /successor count for 2@bb00/, d => { d.ops[2].links.pop() }],
    ["mixed-zero", /successor count for 1@aa/, d => { d.ops[0].links = [[1, 4]] }],
    ["mixed-zero", /successor count for 4@bb/, d => { d.ops[5].links = [[2, 5]] }], // increments have no successors
    ["mixed-zero", /wrong successors/, d => { d.ops[3].links = [[1, 4], [1, 4]] }], // counted twice
    ["mixed-zero", /wrong successors/, d => { d.ops[6].links = [[2, 6]] }],
    ["mixed-zero", /successor order/, d => { d.ops[2].links.reverse() }],
    ["mixed-zero", /successor actor/, d => { d.ops[6].links = [[4, 6]] }],
    ["mixed-zero", /counter actors/, d => { d.actors.push("dd") }],
    ["mixed-zero", /change count/, d => { d.changes.push({ actor: 3, seq: 2, maxOp: 7, deps: [7] }) }],
    ["mixed-zero", /duplicate/, d => { d.changes[2].seq = 1 }],
    ["mixed-zero", /maximum/, d => { d.changes[7].maxOp++ }],
    ["mixed-zero", /wrong dependencies/, d => { d.changes[7].deps = [5] }],
    ["mixed-zero", /out-of-order/, d => { d.changes[1].deps = [7] }],
    ["mixed-zero", /head index/, d => { d.index = [6] }],
    ["mixed-zero", /head-hash/, d => { d.heads = [histories.get("mixed-zero").end.at(-2).hash] }],
    // A delete has no row. Its only trace is a link from each counter it ended.
    ["delete-both", /operation count/, d => { d.ops.splice(5, 0, { key: "n", id: [1, 11], action: 3, meta: 0, links: [] }) }],
    ["delete-both", /assignment/, d => { d.ops[3].action = 3 }],
    ["delete-both", /successor count for 9@bb00/, d => { d.ops[2].links.pop() }],
    ["delete-both", /successor count for 10@bb/, d => { d.ops[3].links = [] }],
    ["delete-both", /successor count for 12@bb00/, d => { d.ops[5].links.unshift([1, 11]) }],
    ["delete-both", /wrong successors for 10@bb/, d => { d.ops[3].links = [[2, 10]] }], // a concurrent increment instead
    ["delete-both", /successor order for 9@bb00/, d => { d.ops[2].links.reverse() }],
  ]) {
    const { end } = histories.get(name), doc = build(end, orders[name])
    mutate(doc)
    assert.throws(() => verifyCounterDocument(encode(doc), end), { kind: "invalid", message: reason }, String(mutate))
  }
})

test("missing, empty, repeated, compressed and misplaced columns are refused", () => {
  const { end } = histories.get("mixed-zero")
  const raw = [3, 3, 4, 0, 3, 1]
  const rename = (from, to) => columns => columns.map(([spec, data]) => [spec === from ? to : spec, data])
  for (const [edit, message, kind = "invalid"] of [
    [replace(0x57, null), /wrong value for 2@bb00/],
    [replace(0x57, []), /empty value column/],
    [replace(0x57, raw.slice(0, -1)), /wrong value for 6@bc/],
    [replace(0x57, [...raw, 0]), /extra value data/],
    [columns => columns.flatMap(c => c[0] === 0x57 ? [c, c] : [c]), /column-unique/],
    [columns => [...columns.filter(c => c[0] !== 0x57), [0x57, Buffer.from(raw)]], /column-order/],
    [rename(0x57, 0x5f), /compressed column/, "unsupported"],
    [columns => [[0x01, Buffer.from([0, 8])], ...columns], /column 0x1$/, "unsupported"],
    [columns => [[0x13, Buffer.from([0, 8])], ...columns], /column 0x13$/, "unsupported"],
    [replace(0x56, null), /missing column 0x56/],
    [replace(0x80, null), /missing column 0x80/],
    [replace(0x34, null), /omitted column 0x34/, "unsupported"],
    [replace(0x34, [7, 1]), /insert operation/, "unsupported"],
    [replace(0x15, [0, 8]), /null run/],
    [replace(0x56, [0, 8]), /null run/],
    [replace(0x56, [7, 24]), /equal-length/],
    [replace(0x56, [0x80, 8, 24]), /assignments exceeds/, "unsupported"],
    [replace(0x81, [0x77, 1, 2, 1, 1, 2, 2, 3, 0, 0]), /extra successor/],
  ]) {
    const doc = { ...build(end, orders["mixed-zero"]), edit }
    assert.throws(() => verifyCounterDocument(encode(doc), end), { kind, message }, String(message))
  }
  const doc = { ...build(end, orders["mixed-zero"]), extraChanges: [[0x57, Buffer.from([1])]] }
  assert.throws(() => verifyCounterDocument(encode(doc), end), { kind: "unsupported", message: /column 0x57/ })
})

test("only the counter layout admits values, and it admits no other profile's columns", () => {
  for (const [name, { end }] of histories) {
    const hex = encode(build(end, orders[name]))
    for (const check of [reconstructDocument, verifyRegisterDocument, verifyMapDocument, verifyListDocument]) {
      assert.throws(() => check(hex, end), { kind: "unsupported", message: /column 0x57/ }, name)
    }
  }
  const map = mapEdit(mapEdit([], "aa", ["put", ["n"], { map: {} }]), "aa", ["put", ["n", "x"], t])
  const list = listEdit(listEdit([], "aa", ["put", ["n"], { list: [] }]), "aa", ["insert", ["n", 0], t])
  for (const [history, check, action, child] of [
    [map, verifyMapDocument, 0, { key: "x", obj: [0, 1] }],
    [list, verifyListDocument, 2, { obj: [0, 1], elem: [null, 0], insert: true }],
  ]) {
    const doc = { actors: ["aa"], changes: [{ seq: 1, maxOp: 1 }, { seq: 2, maxOp: 2, deps: [0] }], heads: [history[1].hash],
      ops: [{ key: "n", id: [0, 1], action, meta: 0 }, { ...child, id: [0, 2], meta: 2 }] }
    check(encode(doc), history)
    assert.throws(() => verifyCounterDocument(encode(doc), history), { kind: "unsupported", message: /column 0x1$/ })
  }
  // Registers of null and Booleans fit both root layouts. The older profile
  // still accepts a successor group in any order, and this one does not.
  const base = author([], "aa", put(f))
  const plain = [...base, ...["bb", "cc"].map(actor => author(base, actor, put(t)).at(-1))]
  const doc = build(plain, "1@aa 2@bb 2@cc")
  for (const check of [verifyRegisterDocument, verifyCounterDocument]) check(encode(doc), plain)
  doc.ops[0].links.reverse()
  verifyRegisterDocument(encode(doc), plain)
  assert.throws(() => verifyCounterDocument(encode(doc), plain), { kind: "invalid", message: /successor order/ })
})

test("damaged files are input errors, and faults in the schedule are not", () => {
  const { end } = histories.get("wide"), hex = saves.wide
  for (const data of [null, hex.slice(1), hex.toUpperCase(), hex + hex, hex.slice(0, -2), hex.slice(0, -2) + "00"]) {
    assert.throws(() => verifyCounterDocument(data, end), { kind: "invalid" })
  }
  // An unknown type must not pass as false, nor blame the file.
  const one = author([], "aa", put(f))
  for (const value of [{ uint: "1" }, { str: "1" }, {}, null]) {
    assert.throws(() => verifyCounterDocument(encode(build(one, "1@aa")), [{ ...one[0], value }]), e => !e.kind)
  }
  const bug = Error("internal")
  const broken = new Proxy(end, { get() { throw bug } })
  assert.throws(() => verifyCounterDocument(hex, broken), e => e === bug && !e.kind)
})
