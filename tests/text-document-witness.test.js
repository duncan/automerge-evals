import { test } from "node:test"
import assert from "node:assert/strict"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { chunk, Cursor, DEFLATE, documentBody, rle, uleb } from "../runner/format.js"
import { listCounterEdit } from "../runner/list-counter-model.js"
import { reconstructDocument } from "../runner/read-reconstruction.js"
import {
  verifyCompressedListCounterDocument, verifyCounterDocument, verifyListCounterDocument, verifyListDocument,
  verifyMapDocument, verifyRegisterDocument,
} from "../runner/register-document-witness.js"
import { verifyTextDocument } from "../runner/text-document-witness.js"
import { textEdit } from "../runner/text-model.js"
import { textVectors } from "../runner/text-vectors.js"

const plainOnly = { history: [], operations: [] }
const author = (history, actor, ...edits) => edits.reduce((h, edit) => textEdit(h, actor, edit), history)
const create = (text, actor = "aa") => author([], actor, ["put", ["t"], { text }])
const splice = (index, count, insert) => ["splice", ["t"], index, count, insert]
const encode = ({ changes, ops, ...options }) => chunk(0, documentBody(changes, ops, options)).toString("hex")
const replace = (spec, bytes) => columns => columns.map(c => c[0] === spec ? [spec, bytes && Buffer.from(bytes)] : c)
const refuses = (doc, history, message = /./, label = undefined, kind = "invalid") =>
  assert.throws(() => verifyTextDocument(doc?.ops ? encode(doc) : doc, history), { kind, message }, label)

// "4-6@bb" is a run of three rows.
const expand = order => order.split(" ").flatMap(part => {
  const [, first, last = first, actor] = /^(\d+)(?:-(\d+))?@(.+)$/.exec(part)
  return Array.from({ length: last - first + 1 }, (_, i) => `${Number(first) + i}@${actor}`)
})

// The caller states the physical row order, so the witness's own tree walk is
// never the source of an expectation.
function build(history, order) {
  const actors = [...new Set(history.map(tx => tx.actor))].sort()
  const ref = name => {
    const [counter, actor] = name.split("@")
    return [actors.indexOf(actor), Number(counter)]
  }
  const at = hash => history.findIndex(tx => tx.hash === hash)
  const changes = history.map(tx => ({ actor: actors.indexOf(tx.actor), seq: tx.seq, maxOp: tx.start + tx.ops.length - 1, deps: tx.deps.map(at) }))
  const all = history.flatMap(tx => tx.ops)
  const ops = expand(order).map(name => {
    const op = all.find(op => op.id === name), make = op.action === "makeText", bytes = Buffer.from(op.value?.str ?? "")
    return {
      id: ref(name), obj: make ? null : ref(op.object), key: make ? op.key : null,
      elem: make ? null : op.elem === "_head" ? [null, 0] : ref(op.elem),
      insert: !make, action: make ? 4 : 1, meta: make ? 0 : bytes.length * 16 + 6, value: bytes.toString("hex"),
      links: all.filter(op => op.pred.includes(name)).map(op => ref(op.id)).sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    }
  })
  const parents = new Set(history.flatMap(tx => tx.deps))
  const heads = history.map(tx => tx.hash).filter(hash => !parents.has(hash)).sort()
  return { actors, changes, ops, heads, index: heads.map(at) }
}

// As in the splice routes: late is concurrent with both left and next.
const histories = seed => new Map(textVectors(seed).map(v => {
  const { leftActor = "bb", rightActor = "bc" } = v
  const base = author([], "aa", ["put", [v.key], { text: v.initial }], ...v.prefix)
  const left = author(base, leftActor, ...v.left), right = author(base, rightActor, ...v.right)
  const late = author(right, rightActor, v.late).slice(right.length)
  const joined = [...author([...left, ...right.slice(base.length)], leftActor, v.next), ...late]
  return [v.id, author(author(joined, rightActor, v.last), leftActor, v.fresh)]
}))
const all = histories(42)

// Operation rows and whole files observed in saves by the public APIs of Rust
// 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381), from these synthetic histories.
// Both wrote the same bytes, and again after loading them.
const orders = {
  "forward-runs": "1-2@aa 4-7@bc 9@bc 7@bb 4-6@bb 3@aa",
  "backward-runs": "1-2@aa 7@bc 12@bb 6@bc 6-7@bb 5@bc 5@bb 4@bc 4@bb 3@aa",
  "published-run": "1-2@aa 4-5@0100 6-7@02 9@0100 6-8@0100 3@aa 4@02",
  "replace-words": "1-2@aa 13-15@bb 22-23@bc 7-9@bc 13@bc 7-9@bb 3-6@aa",
  "replace-same": "1-2@aa 8@bc 10@bb 5@bc 7@bc 5@bb 3-4@aa",
  "typed-inside": "1-2@aa 7-9@bb 13@bb 3@aa 8@bc 4-6@aa 7@bc",
  "replaced": "1-2@aa 5@bc 7@bb 8@bc 5@bb 3-4@aa",
  "deleted-then-typed": "1-2@aa 6@bc 6@bb 8@bc 7@bb 5@bc 3-4@aa",
  "equal-delete-0": "1@aa 6@bb 5@bc 4@bb 2-3@aa",
  "equal-delete-1": "1@aa 6@bb 9@bb 8@bc 5@bc 2@aa 4@bb 3@aa",
  "equal-greater-0": "1@aa 4@bb 6@bb 9@bb 2@aa 4@bc 3@aa",
  "equal-greater-1": "1-2@aa 6@bb 4@bc 4@bb 9@bb 3@aa",
  "equal-lesser-0": "1@aa 4@bb 6@bb 9@bb 2@aa 4@ba 3@aa",
  "equal-lesser-1": "1-2@aa 6@bb 4@bb 4@ba 9@bb 3@aa",
  "hidden-anchor": "1-2@aa 6-7@bb 8@bc 3@aa 6@bc 4@aa 5@bc",
  "emptied": "1@aa 6@bb 7@bc 2@aa 4@bc 3@aa 6@bc",
  "typed-and-erased": "1-2@aa 8-9@bb 5@bc 4@bc 4-5@bb 3@aa",
  "overlapping-deletes": "1-2@aa 16-21@bb 14@bb 3-4@aa 14@bc 5-9@aa",
  "counter-9-10": "1-4@aa 10-11@bb 9-10@bc 5-8@aa 9@bb",
  "counter-63-64": "1-4@aa 64-65@bb 63-64@bc 5-62@aa 63@bb",
  "astral": "1-2@aa 12@bc 3@aa 7@bb 9@bb 14@bb 4-5@aa 7@bc 6@aa",
  "spellings": "1@aa 11-12@bb00 2@aa 9@bb 3@aa 5-6@bb00 5@bb 4@aa",
  "joiners": "1-2@aa 7@bc 6@bb 3@aa 6@bc 4-5@aa",
  "exact-scalars": "1@aa 11@bb 2@aa 7@bc 9@bc 3-5@aa 7@bb 6@aa",
  "no-ops": "1@aa 2-3@bc 2-3@bb 6@bb",
  "both-ends": "1@aa 15-22@bb 5@bc 4@bb 2-3@aa 5@bb 4@bc 6@bc 6@bb",
  "edited-base": "1@aa 13@aa 15-16@aa 34@bc 37-39@bb 21-22@bb 29-30@bb 2-7@aa 21-23@bc 29@bc 8-12@aa",
  "size-256": "1-169@aa 333@bb 170-171@aa 325@bb 172-173@bc 172-324@bb",
  "size-257": "1-170@aa 335@bb 171-172@aa 327@bb 173-174@bc 173-326@bb",
  "seeded-42": "1@aa 12-15@bc 15-16@bb 12-13@bb 2-6@aa 20@bb 7-11@aa",
}
const saves = {
  "overlapping-deletes": "856f4a831d40a83f00ff010301aa01bb01bc01266a268ed6627aff887f4e879051631316df20d43afd17a464be227860b44e9a0701090309130823024009430956020e01040204110813111505210a230e340242045604571080010a81010a83010b7c0001020102027f017f0102007c01000100790904000100010707007f0002017c0201020102007a027f01027f020707000110000001100100027f000501090000017d00020e04017e6e0002017f0004017f017400100200070102007f02050002017f0e05017b7975010a77040101107f0410017f001016616263646566674e62634c646566676808000401020202017f00030102027d010201020276167401047b027f027f0106",
  "exact-scalars": "856f4a83b0c46e5a00f7010301aa01bb01bc0109eead658e8d38e70cdf3caea88b53c80d4695d60629eee54c78857a3085b4170701090309130823024009430856020e010402041107130c1505210b230c34024204560c571380010c8101048301047c0001020102027f017f0102007c010001007f0603017f00020107007f0002017c02010201020002017f0003010707000109000001090100037e00020500000102007d02057b03017f007f017400097d000100020203007e01007a010a7705027a02017e027f01097f0409017f0002367916361636163616efbbbfefbbbf00efbbbf00efbfbc0defbfbc0a02007f0102007f0103007f017f0102027d097f0206",
  "size-256": "856f4a832e53a3b900c4020301aa01bb01bc019d32101799663de948dcddab16719a7cb6296ab8b7c86938c5368502bc8d4cb10701090309130e23024009430956020e01050205110b13131506210e23123403420556055f4280010881010783010a7c0001020102027f017f0102007c0100010079ab019901e87e9c01e57e9f010107007f0002017c0201020102007a027f01027f0207070001c702000001c702010002ac01007e020098010100017e0002a701017f0002017d00017f9801017f017400c702a901007f0102007f010202990101a9010179a401dd7e019a01e77e017f98010101c7027f04c702017f00c702164b4c4a4e494d4bcfc8cccacec9cdcb2f282c2a2e292d2bafa8ac4a1c543226b9794686c68e4ece2eae6eee1e9e5ede3ebe7efe018141c121a161e1119151032c0300aa0100070197010003027e010202017fc90202017c7b067b0106",
}
const example = (name = "overlapping-deletes") => ({ history: all.get(name), doc: build(all.get(name), orders[name]) })

// Take a save apart into its two directories and put it back with a correct
// checksum. Nothing is decoded here beyond the framing.
function split(hex) {
  const fail = message => { throw Error(message) }
  const file = new Cursor(Buffer.from(hex, "hex"), fail)
  file.take(9)
  const body = file.sized(), c = new Cursor(body, fail)
  for (let n = c.uleb(); n; n--) c.sized()
  for (let n = c.uleb(); n; n--) c.take(32)
  const front = body.subarray(0, c.at)
  const [history, operations] = [0, 1].map(() => Array.from({ length: c.uleb() }, () => [c.uleb(), c.uleb()]))
  const read = list => list.map(([spec, length]) => [spec, c.take(length)])
  return { front, history: read(history), operations: read(operations), back: body.subarray(c.at) }
}
function join({ front, history, operations, back }) {
  const both = [history, operations]
  return chunk(0, Buffer.concat([front,
    ...both.flatMap(list => [uleb(list.length), ...list.flatMap(([spec, data]) => [uleb(spec), uleb(data.length)])]),
    ...both.flatMap(list => list.map(([, data]) => data)), back])).toString("hex")
}
const map = (doc, change) => ({ ...doc, history: doc.history.map(c => change(c, "history")), operations: doc.operations.map(c => change(c, "operations")) })
const pack = ([spec, data]) => [spec | DEFLATE, deflateRawSync(data)]
const unpack = ([spec, data]) => spec & DEFLATE ? [spec ^ DEFLATE, inflateRawSync(data)] : [spec, data]

test("saves by both pinned products, and every scheduled history in observed row order", () => {
  for (const [name, hex] of Object.entries(saves)) {
    const { history, doc } = example(name)
    assert.deepEqual(verifyTextDocument(hex, history), { history: [], operations: name === "size-256" ? [0x57] : [] }, name)
    // Expanded, each is the same file as the controls' own carrier.
    assert.equal(join(map(split(hex), unpack)), encode(doc), name)
  }
  assert.deepEqual([...all.keys()], Object.keys(orders))
  for (const [name, history] of all) {
    const { doc } = example(name), hex = encode(doc)
    assert.deepEqual(verifyTextDocument(hex, history), plainOnly, name)
    // Any two neighboring rows exchanged are out of order, visible or not.
    for (let i = 1; i < doc.ops.length; i++) {
      const ops = doc.ops.with(i, doc.ops[i - 1]).with(i - 1, doc.ops[i])
      refuses({ ...doc, ops }, history, /^expected (makeText|insert) /, `${name} ${i}`)
    }
    // No other scheduled history accepts this file, even one with the same text.
    for (const [other, wrong] of all) if (other !== name) refuses(hex, wrong, undefined, `${name} as ${other}`)
  }
})

test("siblings are ordered by descending numeric counter, then actor bytes, each before its descendants", () => {
  // The base ends at 8@aa, so both branches write 9, and bb also 10.
  const base = create("abcdefg"), at = splice(3, 0, "1")
  const branches = [author(base, "bb", splice(7, 0, "."), at), author(base, "bb00", at), author(base, "0100", splice(3, 0, "23"))]
  const history = [...base, ...branches.flatMap(h => h.slice(base.length))]
  const right = "1-4@aa 10@bb 9@bb00 9-10@0100 5-8@aa 9@bb"
  verifyTextDocument(encode(build(history, right)), history)
  for (const order of [
    "1-4@aa 9@bb00 10@bb 9-10@0100 5-8@aa 9@bb", // actors before counters
    "1-4@aa 9@bb00 9-10@0100 10@bb 5-8@aa 9@bb", // "9" above "10"
    "1-4@aa 10@bb 9-10@0100 9@bb00 5-8@aa 9@bb", // ascending actors
    "1-4@aa 10@bb 10@0100 9@bb00 9@0100 5-8@aa 9@bb", // a flat list of insertions
    "1-8@aa 9@bb 10@bb 9@bb00 9-10@0100", // by arrival
  ]) refuses(build(history, order), history, /^expected insert /, order)
})

test("one deletion can end many rows, and each row names exactly its own operations", () => {
  // 10-13@bb delete b to e, and 10-13@bc concurrently d to g.
  const { history, doc } = example()
  const row = name => doc.ops.findIndex(op => `${op.id[1]}@${doc.actors[op.id[0]]}` === name)
  const [b, c, d, e, f] = ["3@aa", "4@aa", "5@aa", "6@aa", "7@aa"].map(row)
  assert.deepEqual([b, c, d, e, f].map(i => doc.ops[i].links), [[[1, 10]], [[1, 11]], [[2, 10], [1, 12]], [[2, 11], [1, 13]], [[2, 12]]])
  const edit = (...changes) => ({ ...doc, ops: changes.reduce((ops, [i, links]) => ops.with(i, { ...ops[i], links }), doc.ops) })
  for (const [changes, message] of [
    [[[b, []]], /wrong successor count for 3@aa/], // one of several rows comes back
    [[[b, []], [c, [[1, 10], [1, 11]]]], /wrong successor count for 3@aa/], // the same total
    [[[b, [[1, 11]]], [c, [[1, 10]]]], /wrong successors for 3@aa/], // from right to left
    [[[b, [[1, 10]]], [c, [[1, 10]]]], /wrong successors for 4@aa/], // the whole change as its first operation
    [[[d, [[1, 12]]]], /wrong successor count for 5@aa/], // one of two concurrent deletions
    [[[d, [[1, 12], [1, 12]]]], /wrong successors for 5@aa/],
    [[[d, [[1, 12], [2, 10]]]], /successor order for 5@aa/],
    [[[f, [[1, 12]]]], /wrong successors for 7@aa/], // by the other author
    [[[f, [[9, 12]]]], /successor actor/],
    [[[0, [[1, 10]]]], /wrong successor count for 1@aa/],
  ]) refuses(edit(...changes), history, message)
  const visible = doc.ops.findIndex(op => !op.links.length && op.insert)
  refuses(edit([visible, [[1, 13]]]), history, /wrong successor count/)
  refuses({ ...doc, ops: doc.ops.toSpliced(d, 1) }, history, "text operation count") // dropped as garbage
  const deletion = { ...doc.ops[b], id: [1, 10], insert: false, action: 3, meta: 0, value: "", elem: [0, 3], links: [] }
  refuses({ ...doc, ops: doc.ops.toSpliced(b + 1, 0, deletion) }, history, "text operation count") // its own row
  const more = columns => columns.map(([spec, data]) => [spec, [0x81, 0x83].includes(spec) ? Buffer.concat([data, Buffer.from([0x7f, 1])]) : data])
  refuses({ ...doc, edit: more }, history, "extra successor data")

  // 250 scalars go at once, in a change without any row of its own.
  const wide = author(create("x".repeat(250)), "bb", splice(0, 250, "")), cleared = build(wide, "1-251@aa")
  verifyTextDocument(encode(cleared), wide)
  cleared.ops[200].links = []
  refuses(cleared, wide, /wrong successor count for 201@aa/)
})

test("each scalar keeps its exact UTF-8, without normalization, truncation or a shared run", () => {
  const scalars = ["a", "\0", "\u007f", "\u0080", "\u07ff", "\u0800", "\ud7ff", "\ue000", "\ufeff", "\ufffc", "\ufffd", "\uffff", "\u{10000}", "\u{10ffff}", "e", "\u0301", "\u00e9"]
  const history = create(scalars.join("")), order = `1-${scalars.length + 1}@aa`, doc = build(history, order)
  const sizes = [1, 1, 1, 2, 2, 3, 3, 3, 3, 3, 3, 3, 4, 4, 1, 2, 2]
  assert.deepEqual(doc.ops.slice(1).map(op => op.meta), sizes.map(n => n * 16 + 6))
  verifyTextDocument(encode(doc), history)
  const change = (i, fields) => ({ ...doc, ops: doc.ops.with(i, { ...doc.ops[i], ...fields }) })
  const text = value => ({ value: Buffer.from(value).toString("hex"), meta: Buffer.byteLength(value) * 16 + 6 })
  for (const [i, fields, message] of [
    [17, text("e\u0301"), /wrong operation for 18@aa/],
    [17, text("\u00e8"), /wrong value for 18@aa/],
    [1, text("A"), /wrong value for 2@aa/],
    [2, text(""), /wrong operation for 3@aa/],
    [2, { value: "c080", meta: 2 * 16 + 6 }, /wrong operation for 3@aa/], // an overlong NUL
    [9, text(""), /wrong operation for 10@aa/], // a stripped U+FEFF
    [10, text("\ufffd"), /wrong value for 11@aa/],
    [13, { value: "eda080edb080", meta: 6 * 16 + 6 }, /wrong operation for 14@aa/], // surrogates
    [13, { value: "f0908081" }, /wrong value for 14@aa/],
    [13, { meta: 2 * 16 + 6 }, /wrong operation for 14@aa/], // UTF-16 length
    [13, { meta: 16 + 6 }, /wrong operation for 14@aa/], // scalar length
    [13, { meta: 4 * 16 + 7 }, /wrong operation for 14@aa/], // bytes, not text
    [13, { value: "f09080" }, /wrong value for 14@aa/],
    [4, { value: "80" }, /wrong value for 5@aa/], // Latin-1
    [17, { value: "c3a900" }, /extra value data/],
    [0, { value: "00" }, /wrong value for 2@aa/],
  ]) refuses(change(i, fields), history, message, `${i} ${JSON.stringify(fields)}`)

  // The same bytes as one element of two scalars, or divided within a scalar.
  const pair = create("\u00e9x"), two = build(pair, "1-3@aa")
  two.ops[1] = { ...two.ops[1], meta: 54, value: "c3a978" }
  refuses({ ...two, ops: two.ops.slice(0, 2) }, pair, "text operation count")
  two.ops[1] = { ...two.ops[1], meta: 22, value: "c3" }
  two.ops[2] = { ...two.ops[2], meta: 38, value: "a978" }
  refuses(two, pair, /wrong operation for 2@aa/)
})

test("identity, anchors, flags and types of every row", () => {
  // Rows of hidden-anchor: 1-2@aa, 6-7@bb, 8@bc, then x as 3@aa, deleted, and ! after it.
  const { history, doc } = example("hidden-anchor")
  const row = name => doc.ops.findIndex(op => `${op.id[1]}@${doc.actors[op.id[0]]}` === name)
  for (const [name, fields, message] of [
    ["6@bc", { elem: [0, 2] }, /wrong element for 6@bc/], // not the deleted anchor
    ["6@bc", { elem: [0, 4] }, /wrong element for 6@bc/],
    ["6@bc", { elem: [2, 3] }, /wrong element for 6@bc/],
    ["6@bc", { elem: [null, 0] }, /wrong element for 6@bc/],
    ["6@bc", { elem: null }, /wrong element for 6@bc/],
    ["6@bc", { elem: [null, 3] }, /partial element ID/],
    ["6@bc", { elem: [3, 3] }, /element actor/],
    ["6@bc", { obj: null }, /wrong object for 6@bc/],
    ["6@bc", { obj: [0, 2] }, /wrong object for 6@bc/],
    ["6@bc", { insert: false }, /wrong insert flag for 6@bc/],
    ["6@bc", { key: "t" }, /wrong key for 6@bc/],
    ["6@bc", { action: 3 }, /wrong operation for 6@bc/],
    ["6@bc", { action: 7 }, /wrong operation for 6@bc/], // a mark
    ["6@bc", { action: 4, meta: 0, value: "" }, /wrong operation for 6@bc/],
    ["6@bc", { id: [1, 6] }, /expected insert 6@bc/],
    ["6@bc", { id: [3, 6] }, /operation actor/],
    ["2@aa", { elem: [0, 1] }, /wrong element for 2@aa/],
    ["1@aa", { action: 2 }, /wrong operation for 1@aa/], // a list
    ["1@aa", { action: 1 }, /wrong operation for 1@aa/],
    ["1@aa", { meta: 6 }, /wrong operation for 1@aa/],
    ["1@aa", { key: "T" }, /wrong key for 1@aa/],
    ["1@aa", { insert: true }, /wrong insert flag for 1@aa/],
    ["1@aa", { elem: [null, 0] }, /wrong element for 1@aa/],
  ]) {
    const i = row(name)
    refuses({ ...doc, ops: doc.ops.with(i, { ...doc.ops[i], ...fields }) }, history, message, `${name} ${JSON.stringify(fields)}`)
  }
  // Keys keep their spelling too. This one is decomposed.
  const spelled = example("spellings")
  spelled.doc.ops[0].key = "\u00e9"
  refuses(spelled.doc, spelled.history, /wrong key for 1@aa/)
})

test("history: operation ranges, authors, heads and the exact order of each dependency group", () => {
  const { history, doc } = example()
  const edit = (i, fields) => ({ ...doc, changes: doc.changes.with(i, { ...doc.changes[i], ...fields }) })
  // The stored maximum counts every operation of a change, not its rows or its start.
  const erased = history.findIndex(tx => tx.actor === "bb" && tx.seq === 1)
  assert.equal(doc.changes[erased].maxOp, 13)
  for (const maxOp of [9, 10, 12, 14]) refuses(edit(erased, { maxOp }), history, /wrong maximum for 10@bb/, String(maxOp))
  refuses(edit(erased, { seq: 9 }), history, /unknown or duplicate text change/)
  refuses(edit(erased, { actor: 2 }), history, /unknown or duplicate text change/)
  refuses(edit(erased, { deps: [] }), history, /wrong dependencies for 10@bb/)
  refuses(edit(0, { deps: [1] }), history, "out-of-order dependency")
  refuses({ ...doc, changes: doc.changes.slice(0, -1), index: [] }, history, "text change count")
  refuses({ ...doc, actors: [...doc.actors, "cc"] }, history, "text actors")
  refuses({ ...doc, heads: ["00".repeat(32)], index: [] }, history, /^head-hash/)
  refuses({ ...doc, index: [0] }, history, "head index does not match hash")
  verifyTextDocument(encode({ ...doc, index: [] }), history)

  // A reader takes the hashes in stored order, so another order is another change.
  for (const name of all.keys()) {
    const { history, doc } = example(name)
    for (const [i, { deps }] of doc.changes.entries()) if (deps.length > 1) {
      const changes = doc.changes.with(i, { ...doc.changes[i], deps: deps.toReversed() })
      refuses({ ...doc, changes }, history, /^dependency order for /, name)
    }
  }
  assert.ok(doc.changes.some(({ deps }) => deps.length > 1))

  // Concurrent changes themselves may be stored in any order, with indices to
  // match. Here fifteen of them have one child, so hash and index order differ.
  const base = create("ab"), actors = Array.from({ length: 15 }, (_, i) => (i + 1).toString(16).padStart(2, "0"))
  const tips = actors.map(actor => author(base, actor, splice(1, 0, actor)).at(-1))
  const fan = author([...base, ...tips], "01", splice(0, 0, "!"))
  const order = `1@aa 6@01 2@aa ${actors.toReversed().map(actor => `4-5@${actor}`).join(" ")} 3@aa`
  for (const stored of [fan, [...base, ...tips.toReversed(), fan.at(-1)]]) {
    const doc = build(stored, order), { deps } = doc.changes.at(-1), ascending = deps.toSorted((a, b) => a - b)
    verifyTextDocument(encode(doc), fan)
    assert.equal(deps.length, 15)
    assert.notDeepEqual(deps, ascending)
    for (const other of [ascending, deps.with(3, deps[4]).with(4, deps[3])]) {
      const changes = doc.changes.with(-1, { ...doc.changes.at(-1), deps: other })
      refuses({ ...doc, changes }, fan, /^dependency order for 6@01/)
    }
  }
})

test("any column may be compressed, and the result names which were", () => {
  const specs = {
    history: [0x01, 0x03, 0x13, 0x23, 0x40, 0x43, 0x56],
    operations: [0x01, 0x02, 0x11, 0x13, 0x15, 0x21, 0x23, 0x34, 0x42, 0x56, 0x57, 0x80, 0x81, 0x83],
  }
  const { history } = example("size-256"), stored = split(saves["size-256"]), base = map(stored, unpack)
  assert.deepEqual(verifyTextDocument(join(base), history), plainOnly)
  assert.deepEqual(verifyTextDocument(join(map(base, pack)), history), specs)
  for (const directory of ["history", "operations"]) for (const spec of specs[directory]) {
    const one = map(base, (c, name) => name === directory && c[0] === spec ? pack(c) : c)
    assert.deepEqual(verifyTextDocument(join(one), history), { ...plainOnly, [directory]: [spec] }, `${directory} ${spec}`)
  }

  // A compressed column has to hold the same exact bytes, in one whole stream.
  const value = data => join(map(base, c => c[0] === 0x57 ? [0x5f, data] : c))
  const text = base.operations.find(c => c[0] === 0x57)[1], packed = deflateRawSync(text)
  refuses(value(deflateRawSync(text.toString().toUpperCase())), history, /^wrong value for/)
  refuses(value(deflateRawSync(text.subarray(1))), history, /^wrong value for/)
  refuses(value(deflateRawSync(Buffer.concat([text, Buffer.from("!")]))), history, "extra value data")
  refuses(value(packed.subarray(0, -1)), history, /^malformed compressed column 0x57/)
  refuses(value(Buffer.concat([packed, Buffer.from([0])])), history, /^trailing data in compressed column 0x57/)
  refuses(value(deflateRawSync("")), history, /^empty compressed column 0x57/)
  refuses(value(deflateRawSync(Buffer.alloc(1024 * 1024))), history, /^column data exceeds/, "budget", "unsupported")
  const damaged = saves["size-256"].slice(0, -2) + "01"
  refuses(damaged, history, "chunk-checksum")
})

test("missing, extra and misplaced columns are refused, marks and change messages included", () => {
  const { history, doc } = example(), rows = doc.ops.length
  for (const [edit, message, kind] of [
    [replace(0x57, null), /wrong value/],
    [replace(0x57, []), "empty value column"],
    [replace(0x34, null), "omitted column 0x34", "unsupported"],
    [replace(0x13, null), "missing column 0x13"],
    [replace(0x01, null), "missing column 0x1"],
    [replace(0x80, null), "missing column 0x80"],
    [replace(0x81, null), "successor index 0 out of bounds"],
    [replace(0x80, rle(Array(rows - 1).fill(0), uleb)), /^column-equal-length/],
    [c => [...c, [0x94, uleb(rows)]], "column 0x94", "unsupported"], // mark expansion
    [c => [...c, [0xa5, Buffer.from([0, rows])]], "column 0xa5", "unsupported"], // mark names
    [c => c.toReversed(), "column-order"],
    [c => c.flatMap(x => x[0] === 0x57 ? [x, pack(x)] : [x]), "column-unique"],
  ]) refuses({ ...doc, edit }, history, message, String(edit), kind)
  const extra = column => ({ ...doc, extraChanges: [column] })
  refuses(extra([0x35, Buffer.from([0, doc.changes.length])]), history, "column 0x35", "message", "unsupported")
  const late = columns => columns.map(c => c[0] === 0x23 ? [0x23, rle(doc.changes.map((_, i) => i ? 0 : 1), uleb)] : c)
  refuses({ ...doc, editChanges: late }, history, "nonzero time", "time", "unsupported")
})

test("the smallest texts, and the limits of the profile", () => {
  const none = chunk(0, Buffer.from([0, 0, 0, 0])).toString("hex")
  assert.deepEqual(verifyTextDocument(none, []), plainOnly)
  const empty = create(""), file = encode(build(empty, "1@aa"))
  assert.deepEqual(verifyTextDocument(file, empty), plainOnly)
  // The only scalar follows the head, so no element has an actor.
  const one = create("x")
  verifyTextDocument(encode(build(one, "1-2@aa")), one)
  refuses(none, empty, "text actors")
  refuses(file, [], "text actors")
  refuses(file, one, "text operation count")
  // Empty again is not the same as never typed.
  const erased = author(one, "aa", splice(0, 1, ""))
  verifyTextDocument(encode(build(erased, "1-2@aa")), erased)
  refuses(file, erased, "text change count")

  const full = create("x".repeat(511)), doc = build(full, "1-512@aa")
  verifyTextDocument(encode(doc), full)
  doc.ops.push({ ...doc.ops.at(-1), id: [0, 513], elem: [0, 512] })
  refuses(doc, full, /^assignments exceeds/, "rows", "unsupported")
  const long = Array.from({ length: 63 }).reduce(h => author(h, "aa", splice(0, 0, "x")), create(""))
  const order = `1@aa ${Array.from({ length: 63 }, (_, i) => `${64 - i}@aa`).join(" ")}`
  verifyTextDocument(encode(build(long, order)), long)
  for (const hex of [null, "0", "zz", file.toUpperCase(), file + file, file.slice(0, -2), one[0].bytes]) refuses(hex, empty, undefined, String(hex))
})

test("a fault in the schedule is never blamed on the save", () => {
  const { history, doc } = example(), hex = encode(doc)
  const change = (action, fields) => {
    const i = history.findLastIndex(tx => tx.ops.some(op => op.action === action)), tx = history[i]
    const at = tx.ops.findIndex(op => op.action === action)
    return history.with(i, { ...tx, ops: tx.ops.with(at, { ...tx.ops[at], ...fields }) })
  }
  for (const [wrong, message] of [
    [change("insert", { elem: "99@aa" }), /one tree of insertions/],
    [change("insert", { value: { str: "ab" } }), /one scalar/],
    [change("insert", { value: { str: "" } }), /one scalar/],
    [change("insert", { value: { str: "\ud800" } }), /one scalar/],
    [change("insert", { pred: ["2@aa"] }), /only insertions and deletions/],
    [change("insert", { action: "put" }), /only insertions and deletions/],
    [change("insert", { object: "2@aa" }), /an operation on the text/],
    [change("insert", { id: "98@aa" }), /consecutive operation IDs/],
    [change("del", { elem: "2@aa" }), /a deletion of one scalar/],
    [change("del", { pred: [] }), /a deletion of one scalar/],
    [change("del", { elem: "99@aa", pred: ["99@aa"] }), /a deletion of one scalar/],
    [change("makeText", { action: "insert", elem: "_head", value: { str: "x" } }), /a single text/],
  ]) assert.throws(() => verifyTextDocument(hex, wrong), error => message.test(error.message) && error.kind === undefined, String(message))
})

test("earlier profiles still refuse texts, and this one refuses lists", () => {
  const hex = encode(build(create("x"), "1-2@aa"))
  const list = listCounterEdit([], "aa", ["put", ["t"], { list: [] }])
  const item = listCounterEdit(list, "aa", ["insert", ["t", 0], { counter: "1" }])
  for (const check of [reconstructDocument, verifyRegisterDocument, verifyMapDocument, verifyListDocument, verifyCounterDocument]) {
    assert.throws(() => check(hex, item), { kind: "unsupported" }, check.name)
  }
  // These have the same columns, so only the schedule and the rows can differ.
  const base = encode(build(create(""), "1@aa"))
  for (const check of [verifyListDocument, verifyListCounterDocument, verifyCompressedListCounterDocument]) {
    assert.throws(() => check(base, list), { kind: "invalid", message: /wrong assignment for 1@aa/ }, check.name)
  }
  const body = make => encode({ changes: [{ seq: 1, maxOp: 1 }], ops: [{ id: [0, 1], key: "t", action: make, meta: 0 }], heads: [list[0].hash] })
  assert.equal(verifyListCounterDocument(body(2), list), undefined)
  refuses(body(2), create(""), /wrong operation for 1@aa/)
  // A compressed text save is still beyond the plain list profiles.
  assert.throws(() => verifyListCounterDocument(saves["size-256"], item), { kind: "unsupported", message: "compressed column" })
})
