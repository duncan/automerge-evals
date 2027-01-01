import { test } from "node:test"
import assert from "node:assert/strict"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { chunk, Cursor, DEFLATE, documentBody, rle, uleb } from "../runner/format.js"
import { verifyMarkDocument } from "../runner/mark-document-witness.js"
import { markCut, markEdit } from "../runner/mark-model.js"
import { markVectors } from "../runner/mark-vectors.js"
import { verifyCompressedListCounterDocument, verifyListDocument } from "../runner/register-document-witness.js"
import { verifyTextDocument } from "../runner/text-document-witness.js"

const plainOnly = { history: [], operations: [] }
const author = (history, actor, ...edits) => edits.reduce((h, edit) => markEdit(h, actor, edit), history)
const create = text => author([], "aa", ["put", ["t"], { text }])
const splice = (index, count, insert) => ["splice", ["t"], index, count, insert]
const mark = (start, end, name, value, expand = "none") => ["mark", ["t"], start, end, name, value, expand]
const unmark = (start, end, name, expand = "none") => ["unmark", ["t"], start, end, name, expand]
const encode = ({ changes, ops, ...options }) => chunk(0, documentBody(changes, ops, options)).toString("hex")
const bytes = text => ({ value: Buffer.from(text).toString("hex"), meta: Buffer.byteLength(text) * 16 + 6 })
const refuses = (doc, history, message = /./, label = undefined, kind = "invalid") =>
  assert.throws(() => verifyMarkDocument(doc?.ops ? encode(doc) : doc, history), { kind, message }, label)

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
  const ops = expand(order).map(id => {
    const op = all.find(op => op.id === id), { str, bool } = op.value ?? {}
    if (op.action === "makeText") return { id: ref(id), key: op.key, action: 4, meta: 0 }
    return {
      id: ref(id), obj: ref(op.object), elem: op.elem === "_head" ? [null, 0] : ref(op.elem), insert: true,
      action: op.action === "insert" ? 1 : 7, ...(str === undefined ? { meta: { true: 2, false: 1 }[bool] ?? 0, value: "" } : bytes(str)),
      name: op.name ?? null, expand: op.expand ?? false,
      links: all.filter(op => op.pred.includes(id)).map(op => ref(op.id)).sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    }
  })
  const parents = new Set(history.flatMap(tx => tx.deps))
  const heads = history.map(tx => tx.hash).filter(hash => !parents.has(hash)).sort()
  return { actors, changes, ops, heads, index: heads.map(at) }
}
const all = new Map(markVectors(42).map(({ id, history }) => [id, history]))

// Operation rows and whole files observed in saves by the public APIs of Rust
// 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381), from these synthetic histories.
// Both wrote the same bytes, and again after loading them.
const orders = {
  "typed-before": "1-2@aa 6@aa 10@bb 8@bc 8@bb 3-4@aa 7@aa 9-10@bc 9@bb 5@aa",
  "typed-after": "1-2@aa 10@bb 8@bc 8@bb 6@aa 3-4@aa 9-10@bc 9@bb 7@aa 5@aa",
  "typed-both": "1-2@aa 6@aa 10@bb 8@bc 8@bb 3-4@aa 9-10@bc 9@bb 7@aa 5@aa",
  "typed-none": "1-2@aa 10@bb 8@bc 8@bb 6@aa 3-4@aa 7@aa 9-10@bc 9@bb 5@aa",
  "edge-before-lesser": "1-2@aa 10@bc 10@bb 3-4@aa 11@bc 11@bb 5-6@aa 14@bb 12@bc 7-8@aa 15@bb 13@bc 9@aa 12-13@bb",
  "edge-before-greater": "1-2@aa 10@bb 10@ba 3-4@aa 11@bb 11@ba 5-6@aa 14@ba 12@bb 7-8@aa 15@ba 13@bb 9@aa 12-13@ba",
  "edge-after-lesser": "1-2@aa 10@bc 10@bb 3-4@aa 11@bc 11@bb 5-6@aa 14@bb 12@bc 7-8@aa 15@bb 13@bc 9@aa 12-13@bb",
  "edge-after-greater": "1-2@aa 10@bb 10@ba 3-4@aa 11@bb 11@ba 5-6@aa 14@ba 12@bb 7-8@aa 15@ba 13@bb 9@aa 12-13@ba",
  "edge-both-lesser": "1-2@aa 10@bc 10@bb 3-4@aa 11@bc 11@bb 5-6@aa 14@bb 12@bc 7-8@aa 15@bb 13@bc 9@aa 12-13@bb",
  "edge-both-greater": "1-2@aa 10@bb 10@ba 3-4@aa 11@bb 11@ba 5-6@aa 14@ba 12@bb 7-8@aa 15@ba 13@bb 9@aa 12-13@ba",
  "edge-none-lesser": "1-2@aa 10@bc 10@bb 3-4@aa 11@bc 11@bb 5-6@aa 14@bb 12@bc 7-8@aa 15@bb 13@bc 9@aa 12-13@bb",
  "edge-none-greater": "1-2@aa 10@bb 10@ba 3-4@aa 11@bb 11@ba 5-6@aa 14@ba 12@bb 7-8@aa 15@ba 13@bb 9@aa 12-13@ba",
  "meet-alike-end-first": "1-2@aa 9@bb 3@aa 10@bb 9@bc 17@bb 4@aa 10@bc 5@aa 11@bb 6@aa 12@bb 16@bb 11@bc 7@aa 12@bc 8@aa 13-15@bc",
  "meet-unlike-end-first": "1-2@aa 9@bb 3@aa 17@bb 10@bb 9@bc 4@aa 10@bc 5@aa 11@bb 6@aa 12@bb 11@bc 16@bb 7@aa 12@bc 8@aa 13-15@bc",
  "meet-alike-begin-first": "1-2@aa 9@bb 3@aa 12@bc 17@bb 10@bb 4@aa 13@bc 5@aa 11@bb 6@aa 14@bc 12@bb 16@bb 7@aa 15@bc 8@aa 9-11@bc",
  "meet-unlike-begin-first": "1-2@aa 9@bb 3@aa 17@bb 12@bc 10@bb 4@aa 13@bc 5@aa 11@bb 6@aa 14@bc 12@bb 16@bb 7@aa 15@bc 8@aa 9-11@bc",
  "stacked-lesser": "1-2@aa 8@bc 8@bb 15@bb 3@aa 9@bc 14@bb 9@bb 4-5@aa 10@bc 10@bb 13@bb 6@aa 11@bc 11-12@bb 7@aa",
  "stacked-greater": "1-2@aa 8@bb 15@bb 8@ba 3@aa 9@bb 9@ba 14@bb 4-5@aa 10@bb 13@bb 10@ba 6@aa 11-12@bb 11@ba 7@aa",
  "expired-bold": "1-2@aa 8@bb 5@aa 3@aa 7@bc 9@bb 6@aa 4@aa",
  "expired-linked": "1-2@aa 7@aa 5@aa 3@aa 8@aa 10@bb 9@bc 11@bb 6@aa 4@aa",
  "expired-flags": "1-2@aa 26@bb 11@aa 3@aa 12@aa 4@aa 25@bb 13@aa 5@aa 14@aa 6@aa 15@aa 24@bb 7@aa 19@bc 23@bb 16@aa 8@aa 17@aa 9@aa 18@aa 10@aa",
  "hidden-children": "1-2@aa 12@bb 7@bb 3@aa 7@bc 9@bc 8@bc 4-5@aa 8@bb 13@bb 6@aa",
  "boundary-children": "1-2@aa 6@aa 10@bb 8@bc 10@bc 3-4@aa 7@aa 9@bc 11@bc 5@aa",
  "marks-on-marks": "1-2@aa 6@aa 3@aa 7-8@aa 12@bc 16@bb 15@bc 14@bc 12@bb 10@aa 4@aa 9@aa 11@aa 13@bc 5@aa",
  "delayed-run": "1-2@aa 6@02 10@02 6-7@0100 10-12@0100 3-4@aa 8-9@0100 13-15@0100 7@02 5@aa",
  "overlap-lesser": "1@aa 8@bb 2-3@aa 8@bc 4@aa 10@bb 5@aa 9@bb 6-7@aa 9@bc",
  "overlap-greater": "1@aa 8@bb 2-3@aa 8@ba 4@aa 10@bb 5@aa 9@bb 6-7@aa 9@ba",
  "overlap-counter": "1@aa 8-9@bb 2-3@aa 11@bb 8@bc 4-5@aa 10@bb 6-7@aa 9@bc",
  "nested": "1@aa 19@bc 9@aa 2@aa 11@aa 3@aa 13@aa 4@aa 20@bc 15@aa 5@aa 16@aa 19@bb 18@bb 6@aa 14@aa 7@aa 12@aa 8@aa 10@aa",
  "unmark-lesser": "1@aa 8@aa 2@aa 10@bb 13@bb 3@aa 10@bc 4@aa 9@aa 5-6@aa 12@bb 11@bb 7@aa 11@bc",
  "unmark-greater": "1@aa 8@aa 2@aa 10@bb 13@bb 3@aa 10@ba 4@aa 9@aa 5-6@aa 12@bb 11@bb 7@aa 11@ba",
  "neighbors": "1@aa 8@aa 2@aa 14@bc 3@aa 9-10@aa 4@aa 11-12@aa 5@aa 15@bc 6@aa 13@aa 16@bb 7@aa 17@bb",
  "delete-across": "1-2@aa 8@aa 3-4@aa 10@aa 15-16@bc 15@bb 9@aa 5-6@aa 11@aa 7@aa",
  "values": "1@aa 23@bb 9@aa 2@aa 10@aa 25@bb 11@aa 3@aa 12@aa 24@bb 23@bc 13@aa 4@aa 14@aa 26@bb 15@aa 5@aa 16@aa 24@bc 17@aa 6@aa 18-19@aa 7@aa 20-21@aa 8@aa 22@aa",
  "nulls": "1@aa 12@bb 10@bb 8@aa 6@aa 2@aa 14@bb 12@bc 10@bc 3@aa 11@bb 13@bb 15@bb 4@aa 11@bc 13@bc 5@aa 16@bc 9@aa 7@aa",
  "names": "1@aa 25@bc 23@bb 9@aa 2@aa 11@aa 3@aa 26@bc 23@bc 13@aa 4@aa 25@bb 15@aa 5@aa 17@aa 6@aa 26@bb 19@aa 7@aa 24@bc 21@aa 8@aa 10@aa 12@aa 14@aa 16@aa 18@aa 20@aa 22@aa 24@bb",
  "name-bytes": "1@aa 7@aa 5@aa 2@aa 9@bb 3@aa 6@aa 8@aa 4@aa 11@bb 10@bb",
  "equivalent-names": "1@aa 6@bb 2@aa 6@bc 3@aa 8@bb 4@aa 7@bb 5@aa 7@bc 9@bb",
  "graphemes": "1@aa 14@bc 2@aa 15@bc 9@aa 3@aa 10@aa 14@bb 4-5@aa 16@bc 16@bb 11@aa 6-7@aa 12@aa 13@bc 8@aa",
  "accent-at-end": "1@aa 6@aa 2@aa 7@aa 10@bb 8@aa 3@aa 12@bc 11@bb 9@aa 4@aa 10@bc 15@bc 13@bc 5@aa",
  "replaced-0": "1@aa 4@bb 4@ba 2@aa 5@ba 6@bb 3@aa",
  "replaced-1": "1@aa 4@ba 2@aa 5@ba 6@bb 4@bb 3@aa",
  "repeated": "1-2@aa 14@bc 14@bb 12@bb 11@bc 9@aa 7@aa 5@aa 3@aa 10@aa 15@bb 13@bc 13@bb 12@bc 11@bb 8@aa 6@aa 4@aa",
  "empty-ranges": "1-2@aa 10@bb 8-9@bb 7-9@bc 6-7@bb 5-6@bc 4@bc 11@bc 4-5@bb 3@aa",
  "empty-text": "1@aa 7@bb 6@bc 4-5@bc 4@bb 8@bb 9@bc 2-3@aa",
  "counter-9-10": "1-2@aa 10@bb 9@bc 3-4@aa 11@bb 10@bc 5-8@aa 9@bb",
  "counter-10-9": "1-2@aa 10@ba 9@bb 3-4@aa 11@ba 10@bb 5-8@aa 9@ba",
  "actor-prefix": "1-2@aa 6@bb00 6@bb 3@aa 7@bb 4@aa 9@bb 7@bb00 5@aa 8@bb",
  "seeded-42": "1@aa 11@bc 7@bb 17@bc 15@bc 8@bb 2@aa 5@aa 16@bc 3-4@aa 6@aa 14@bb 7-10@bc",
}
const saves = {
  "typed-none": "856f4a83bd5dcb1a0097020301aa01bb01bc024800941e1017eedca034200ecd56d945f1bf550f3f5cbc3d74481a913b3e47bfec301c9c88524ec763d1e7b779064721e11e4bb1fd12fd854213792bd17da656070109030a130b23024007430a56020d010402041108130e1505210d230e3402420c560c570a800102a5010a0200020102027e010202017d7f017f02017f007e050202017f7f02017f0008007f0005017e02017f0002017b7f03017e02080700010c0000010c01000208007f02020000017e0002040002017c03027e7d7f0174000c02007d010201040002027e0100020175087e007e7d010302017f7c010c7f0404017f0702017f0704017f0004167f0202167f0004165b7b283c7879297d3e5d0d0000057f04626f6c6400070607",
  "values": "856f4a83dd49f42100e1020301aa01bb01bc0109df12feb497c89741ea80eed5af6597d6927cd8887b73c7ffc9fbea8090f07d0701060306130723024006430856020e010402041104131e15052116231d3402421f56225711800102940105a5012708007d01020108017d7900017f0808027e00020b007f0009017f027f0007017d00027f0b0700011b0000011b0100041800000103007a02080078010902007077010a0076010b0075010c74010d73017f0174001b7e000103007f0103007e010203007f0103007f0209006401167279080f7278090c7f76770a0c75760b0879750c01740d01730e011b7f0402077f0103077f0104077f0103077f0103077f0102077f0102077e01077c0001021602007e0116020002067f1602007e561602007d461600021602007e160061626366616c7365646e756c6c653066671c00050108010d000102017600027e01770176000302017600037f017600037f017600027f017600027f017600020a",
  "name-bytes": "856f4a83471d3166008c020301aa01bb01bc0136ae2650977723c7ac2e5ea4242d36886ca022bbf6b2f8c44aa553a504288a1907010603061307230240064308560210010402041104130c15052108230c3402420e560e5f12800106810102830102940102ad011c03007d01020103017d7e00017f0403027e7f0206007f0004017f027f0002017d00027f060700010a0000010a01000407000001030079020001037d01007f0174000a04007f01040002017501067e7d077a03027c077f010a7f0402077d010701020702017f077a00364616862016020002167f007bbf7fff87f99316261e5e39b26152720a0005007f0105007f027f090a016360ac63f930a1a181f9fdfefd0c8cf50d4c1fe64f5a389231031b0005",
  "empty-ranges": "856f4a8325e51b4100cb020301aa01bb01bc01fa74337bb6e2e69711fbfd6d3cc7d67284e3d0b05aab1d07f141d9fbf312956007010a030c130b23024008430d56020e01040204111313131505210e23133402421056155706800102940109a5012d7f00030103027f0102027e010002017f7e03017e00017f0303027a7b0201037f020a007f0006017d0201027f0002017a7e04017e030002010a070001100000011001000202007e0100020277000100020002000100000170000200067a05017a047c037d027e027e7f017400100200030103020201040202017f0002017c087e017e0201777d017e017e0779017e01107f04020102077f010607020102077f017f0002167d02001602007c0200020002167d0200165b6179787a5d110003020201010302010200037f04626f746800027f04626f6c6400017f05616674657200017f04626f6c6400037f066265666f7265000209",
  "seeded-42": "856f4a83c98f9a6500df020301aa01bb01bc019340770e98de3cf7a6f67f68bf05484eec130bd6b2885da4218001ae40b93b1307010a030b130c2302400b430c56021001040204110a1314151021122311340242125615571980010a810102830104940104a5011602007f0102020201030202017a7f000100010002017f04020279000203017d05010a007f0004017f0202017e020175000100027f02017f037f020a07000110000001100100030301000107000302000102007f0702007c7902037d02017e020003017f0cefbbbf7e396165663531643500107d00020102027f0102007f0203007f01040272010a7c0a7e797a030b7301020879030101107f0403017f070201020702017f07030102077e001602367f0202167a46002636001602367e020078e2808defbfbc787874727565c3a9efbfbc78e2808de2808d0a007f0102000201020003017f0b02010702060200047f02456d00027f0465cc816d00077f02656d000109",
}
const example = name => ({ history: all.get(name), doc: build(all.get(name), orders[name]) })
const named = (doc, name) => doc.ops.findIndex(op => `${op.id[1]}@${doc.actors[op.id[0]]}` === name)
function change(doc, name, fields) {
  const i = named(doc, name)
  assert.notEqual(i, -1, name)
  return { ...doc, ops: doc.ops.with(i, { ...doc.ops[i], ...fields }) }
}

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
const map = (doc, f) => ({ ...doc, history: doc.history.map(c => f(c, "history")), operations: doc.operations.map(c => f(c, "operations")) })
const pack = ([spec, data]) => [spec | DEFLATE, deflateRawSync(data)]
const unpack = ([spec, data]) => spec & DEFLATE ? [spec ^ DEFLATE, inflateRawSync(data)] : [spec, data]

test("saves by both pinned products, and every scheduled history in observed row order", () => {
  for (const [name, hex] of Object.entries(saves)) {
    const { history, doc } = example(name)
    assert.deepEqual(verifyMarkDocument(hex, history), { history: [], operations: name === "name-bytes" ? [0x57, 0xa5] : [] }, name)
    // Expanded, each is the same file as the controls' own carrier.
    assert.equal(join(map(split(hex), unpack)), encode(doc), name)
  }
  assert.deepEqual([...all.keys()], Object.keys(orders))
  for (const [name, history] of all) {
    const { doc } = example(name), hex = encode(doc)
    assert.deepEqual(verifyMarkDocument(hex, history), plainOnly, name)
    // Any two neighboring rows exchanged are out of order, whether or not the
    // text or its marks would look different.
    for (let i = 1; i < doc.ops.length; i++) {
      const ops = doc.ops.with(i, doc.ops[i - 1]).with(i - 1, doc.ops[i])
      refuses({ ...doc, ops }, history, /^expected (makeText|insert|markBegin|markEnd) /, `${name} ${i}`)
    }
    for (const [other, wrong] of all) if (other !== name) refuses(hex, wrong, undefined, `${name} as ${other}`)
  }
})

test("one wrong flag, name, value or link in any row of any history", () => {
  const values = [{ meta: 0, value: "" }, { meta: 1, value: "" }, { meta: 2, value: "" }, bytes(""), bytes("true"), bytes("null")]
  let rows = 0
  for (const name of all.keys()) {
    const { history, doc } = example(name)
    for (const [i, op] of doc.ops.entries()) {
      const wrong = (fields, message) =>
        refuses({ ...doc, ops: doc.ops.with(i, { ...op, ...fields }) }, history, message, `${name} ${i} ${JSON.stringify(fields)}`)
      wrong({ expand: !op.expand }, /^wrong expansion for /)
      wrong({ name: op.name ? null : "bold" }, /^wrong mark name for /)
      wrong({ insert: !op.insert }, /^wrong insert flag for /)
      wrong({ key: op.key ? op.key + "!" : "t" }, /^wrong key for /)
      wrong({ links: [...op.links ?? [], [0, 1]] }, /^wrong successor count for /)
      if (op.action !== 7) continue
      rows++
      for (const value of values) if (value.meta !== op.meta || value.value !== op.value) wrong(value, /^wrong (operation|value) for /)
      wrong({ action: 1 }, /^wrong operation for /)
      wrong({ action: 3 }, /^wrong operation for /)
      wrong({ elem: [null, op.elem[1] ? 0 : 1] }, /^(wrong|partial) element /)
    }
  }
  assert.ok(rows > 200)
})

test("each end keeps its own flag, whatever the text shows", () => {
  // Two authors type at both edges of a mark before they see it, so each of the
  // four settings reads the same. Only the files tell them apart.
  const flags = { before: [true, false], after: [false, true], both: [true, true], none: [false, false] }
  const shown = Object.keys(flags).map(flag => markCut(all.get(`edge-${flag}-lesser`)).observation)
  for (const { marks, spans } of shown) assert.deepEqual({ marks, spans }, { marks: shown[0].marks, spans: shown[0].spans })
  for (const [flag, [begin, end]] of Object.entries(flags)) {
    const { history, doc } = example(`edge-${flag}-lesser`)
    assert.deepEqual(["10@bb", "11@bb"].map(name => doc.ops[named(doc, name)].expand), [begin, end])
    for (const other of Object.values(flags)) {
      const file = change(change(doc, "10@bb", { expand: other[0] }), "11@bb", { expand: other[1] })
      if (other === flags[flag]) verifyMarkDocument(encode(file), history)
      else refuses(file, history, /^wrong expansion for 1[01]@bb$/, `${flag} as ${other}`)
    }
  }
  // Inverted ends, as if the flag of an end meant that it keeps text out.
  const { history, doc } = example("empty-ranges")
  refuses({ ...doc, ops: doc.ops.map(op => op.action === 7 && !op.name ? { ...op, expand: !op.expand } : op) }, history, /^wrong expansion/)

  // Without any expanding edge a writer may leave the flags out or store them.
  const none = example("typed-none"), rows = none.doc.ops.length, add = column => ({ ...none.doc, edit: c => [...c, column].sort(([a], [b]) => a - b) })
  verifyMarkDocument(encode(add([0x94, uleb(rows)])), none.history)
  refuses(add([0x94, Buffer.from([1, 0, rows - 1])]), none.history, /^empty boolean run$/)
  refuses(add([0x94, Buffer.from([0, rows])]), none.history, /^wrong expansion for 1@aa$/)
})

test("values: false, an empty string, null and the strings that spell them", () => {
  // 9-22@aa mark one scalar each with true, false, "", "false", "null", "0" and null.
  const { history, doc } = example("values")
  const begins = [9, 11, 13, 15, 17, 19, 21].map(n => `${n}@aa`)
  assert.deepEqual(begins.map(name => doc.ops[named(doc, name)].meta), [2, 1, 6, 5 * 16 + 6, 4 * 16 + 6, 16 + 6, 0])
  for (const [name, fields, message] of [
    ["13@aa", { meta: 0 }, /wrong operation for 13@aa/], // empty as null
    ["13@aa", { meta: 7 }, /wrong operation for 13@aa/], // empty bytes
    ["13@aa", bytes("\0"), /wrong operation for 13@aa/],
    ["21@aa", bytes(""), /wrong operation for 21@aa/], // null as empty
    ["21@aa", { meta: 1 }, /wrong operation for 21@aa/], // null as false
    ["11@aa", { meta: 0 }, /wrong operation for 11@aa/], // false as null
    ["15@aa", { meta: 1, value: "" }, /wrong operation for 15@aa/], // "false" as false
    ["15@aa", bytes("False"), /wrong value for 15@aa/],
    ["19@aa", { meta: 1 * 16 + 4, value: "00" }, /wrong operation for 19@aa/], // "0" as an integer
    ["17@aa", { value: "6e756c" }, /wrong value for/], // one byte short, taken from a later row
    ["8@aa", { value: "6700" }, /extra value data/],
  ]) refuses(change(doc, name, fields), history, message, `${name} ${JSON.stringify(fields)}`)
  // Two values exchanged, with every length and byte total unchanged.
  const pair = author(create("ab"), "bb", mark(0, 1, "x", { str: "left" }), mark(1, 2, "x", { str: "wing" }))
  const two = build(pair, "1@aa 4@bb 2@aa 5-6@bb 3@aa 7@bb")
  verifyMarkDocument(encode(two), pair)
  refuses(change(change(two, "4@bb", bytes("wing")), "6@bb", bytes("left")), pair, /wrong value for 4@bb/)

  // Booleans and null alone leave no raw bytes, so that column is absent.
  const bare = author(create(""), "aa", mark(0, 0, "x", { bool: false }, "both"), unmark(0, 0, "x", "after"), mark(0, 0, "x", { str: "" }, "both"))
  const right = build(bare, "1@aa 6-7@aa 4-5@aa 2-3@aa")
  assert.ok(!split(encode(right)).operations.some(([spec]) => spec === 0x57))
  assert.deepEqual(verifyMarkDocument(encode(right), bare), plainOnly)
  refuses(change(right, "6@aa", { meta: 0 }), bare, /wrong operation for 6@aa/)
})

test("names keep their exact scalars, and only a begin has one", () => {
  const { history, doc } = example("names")
  for (const [name, wrong] of [
    ["9@aa", "Bold"], ["11@aa", "bold"], ["13@aa", "bold"], // case and space
    ["15@aa", "bold"], // a stripped U+FEFF
    ["17@aa", ""], ["19@aa", "/~"], ["21@aa", "Constructor"],
    ["23@bb", "bold"], // an unmark of a name that nothing has
  ]) {
    const empty = wrong === ""
    refuses(change(doc, name, { name: wrong }), history, empty ? "empty mark name" : `wrong mark name for ${name}`, name, empty ? "unsupported" : "invalid")
  }
  const same = example("equivalent-names")
  for (const [name, wrong] of [["6@bb", "e\u0301"], ["6@bc", "\u00e9"], ["8@bb", "e\u0301"]]) {
    refuses(change(same.doc, name, { name: wrong }), same.history, `wrong mark name for ${name}`)
  }
  // An end that repeats the name would be another begin.
  refuses(change(doc, "10@aa", { name: "bold" }), history, "wrong mark name for 10@aa")

  const column = f => ({ ...doc, edit: c => c.flatMap(x => x[0] === 0xa5 ? f(x[1]) : [x]) }), rows = doc.ops.length
  const sized = data => Buffer.concat([uleb(data.length), data])
  const only = data => [[0xa5, Buffer.concat([Buffer.from([0, 1, 0x7f]), sized(data), Buffer.from([0]), uleb(rows - 2)])]]
  for (const [f, message, kind] of [
    [() => [], "wrong mark name for 25@bc"], // no names at all
    [() => [[0xa5, Buffer.from([0, rows])]], "all-null column 0xa5"],
    [() => [[0xa5, Buffer.alloc(0)]], /^column-equal-length|^all-null/],
    [data => [[0xa5, Buffer.concat([data, Buffer.from([0, 1])])]], /^assignments|^column-equal-length/],
    [() => only(Buffer.from([0xff])), "invalid UTF-8 mark name"],
    [() => only(Buffer.from("eda080", "hex")), "invalid UTF-8 mark name"],
    [() => only(Buffer.alloc(257, "x")), "mark name length exceeds 256", "unsupported"],
    [() => only(Buffer.alloc(256, "x")), "wrong mark name for 25@bc"],
    [data => [[0xa5, data], pack([0xa5, data])], "column-unique"],
    [data => [[0xa5, data], [0xb5, Buffer.from([0, rows])]], "column 0xb5", "unsupported"],
  ]) refuses(column(f), history, message, String(f), kind)
  // Flags have to cover every row too.
  const flags = example("typed-both")
  for (const data of [Buffer.from([1]), Buffer.alloc(0)]) {
    refuses({ ...flags.doc, edit: c => c.map(x => x[0] === 0x94 ? [0x94, data] : x) }, flags.history, /^column-equal-length/)
  }
  refuses({ ...flags.doc, edit: c => c.filter(([spec]) => spec !== 0x94) }, flags.history, "wrong expansion for 6@aa")
  refuses({ ...flags.doc, edit: c => c.toReversed() }, flags.history, "column-order")
  // Nor may the text itself have a name, even where it is the only row.
  const bare = create(""), extra = [[0xa5, rle(["b"], text => Buffer.from([1, text.charCodeAt()]))]]
  refuses({ ...build(bare, "1@aa"), extra }, bare, "wrong mark name for 1@aa")
})

test("boundaries hold their places: anchors, order, pairs and removals", () => {
  // bold is 5@aa and 6@aa around 3@aa, which is deleted. Then link, 7-8@aa,
  // takes the same scalar and i, 10@bb, follows the end of the link.
  const { history, doc } = example("expired-linked")
  for (const [name, fields, message] of [
    ["10@bb", { elem: [0, 2] }, /wrong element for 10@bb/], // the nearest visible scalar
    ["10@bb", { elem: [0, 3] }, /wrong element for 10@bb/], // the deleted one
    ["10@bb", { elem: [0, 7] }, /wrong element for 10@bb/], // the begin of the link
    ["8@aa", { elem: [0, 7] }, /wrong element for 8@aa/], // an end after its begin
    ["8@aa", { elem: null }, /wrong element for 8@aa/],
    ["8@aa", { elem: [9, 3] }, /element actor/],
    ["8@aa", { obj: null }, /wrong object for 8@aa/],
    ["8@aa", { id: [1, 8] }, /expected markEnd 8@aa/],
    ["8@aa", { id: [0, 7] }, /expected markEnd 8@aa/],
  ]) refuses(change(doc, name, fields), history, message, `${name} ${JSON.stringify(fields)}`)
  for (const ops of [
    doc.ops.filter(op => op.action !== 7), // the text alone
    doc.ops.filter(op => op.action !== 7 || op.name), // begins alone
    doc.ops.toSpliced(named(doc, "7@aa"), 1),
    [...doc.ops, { ...doc.ops[named(doc, "8@aa")], id: [0, 9] }],
  ]) refuses({ ...doc, ops }, history, "mark operation count")
  // All marks after all text, as in a separate list.
  refuses({ ...doc, ops: doc.ops.toSorted((a, b) => (a.action === 7) - (b.action === 7)) }, history, /^expected/)

  // A removal is a row of its own. It ends neither the mark it hides nor any
  // other row, and it stays when a later mark hides it in turn.
  const base = author(create("ab"), "aa", mark(0, 2, "b", { bool: true })), removed = author(base, "bb", unmark(0, 2, "b"))
  const again = author(removed, "aa", mark(0, 2, "b", { bool: true }))
  // Each begin follows the head. Each end follows the last end in the gap.
  const file = build(again, "1@aa 8@aa 6@bb 4@aa 2-3@aa 5@aa 7@bb 9@aa")
  verifyMarkDocument(encode(file), again)
  refuses(change(file, "4@aa", { links: [[1, 6]] }), again, /wrong successor count for 4@aa/)
  refuses(change(change(file, "4@aa", { links: [[1, 6]] }), "5@aa", { links: [[1, 7]] }), again, /wrong successor count for 4@aa/)
  refuses({ ...file, ops: file.ops.filter(op => op.id[0] === 0) }, again, "mark operation count")
  refuses({ ...file, ops: file.ops.filter(op => op.id[1] < 4 || op.id[1] > 7) }, again, "mark operation count")
  // The same text and marks, without their past.
  assert.deepEqual(markCut(again).observation.spans, markCut(base).observation.spans)
  refuses(encode(build(base, "1@aa 4@aa 2-3@aa 5@aa")), again, "mark actors")
})

test("history: the end of a mark is the last operation of its change", () => {
  const { history, doc } = example("nulls")
  const edit = (i, fields) => ({ ...doc, changes: doc.changes.with(i, { ...doc.changes[i], ...fields }) })
  for (const [i, tx] of history.entries()) {
    const { maxOp } = doc.changes[i], first = tx.ops[0].id
    if (tx.ops[0].action === "markBegin") assert.equal(maxOp, tx.start + 1)
    for (const wrong of [maxOp - 1, maxOp + 1]) refuses(edit(i, { maxOp: wrong }), history, `wrong maximum for ${first}`)
  }
  for (const name of all.keys()) {
    const { history, doc } = example(name)
    for (const [i, { deps }] of doc.changes.entries()) if (deps.length > 1) {
      refuses({ ...doc, changes: doc.changes.with(i, { ...doc.changes[i], deps: deps.toReversed() }) }, history, /^dependency order for /, name)
    }
  }
  refuses(edit(1, { deps: [] }), history, /^wrong dependencies for /)
  refuses({ ...doc, heads: ["00".repeat(32)], index: [] }, history, /^head-hash/)
  refuses({ ...doc, index: [0] }, history, "head index does not match hash")
  verifyMarkDocument(encode({ ...doc, index: [] }), history)
  // Delivery order may differ from the order of the file.
  verifyMarkDocument(encode(doc), history.toReversed())
})

test("any column may be compressed, and the result names which were", () => {
  const specs = {
    history: [0x01, 0x03, 0x13, 0x23, 0x40, 0x43, 0x56],
    operations: [0x01, 0x02, 0x11, 0x13, 0x15, 0x21, 0x23, 0x34, 0x42, 0x56, 0x57, 0x80, 0x81, 0x83, 0x94, 0xa5],
  }
  const { history } = example("seeded-42"), base = split(saves["seeded-42"])
  assert.deepEqual(verifyMarkDocument(join(map(base, pack)), history), specs)
  for (const directory of ["history", "operations"]) for (const spec of specs[directory]) {
    const one = map(base, (c, name) => name === directory && c[0] === spec ? pack(c) : c)
    assert.deepEqual(verifyMarkDocument(join(one), history), { ...plainOnly, [directory]: [spec] }, `${directory} ${spec}`)
  }
  // A compressed column has to hold the same exact bytes, in one whole stream.
  for (const spec of [0x94, 0xa5]) {
    const data = base.operations.find(c => c[0] === spec)[1], packed = deflateRawSync(data)
    const stored = data => join(map(base, c => c[0] === spec ? [spec | DEFLATE, data] : c)), field = `compressed column 0x${spec.toString(16)}`
    refuses(stored(packed.subarray(0, -1)), history, `malformed ${field}`)
    refuses(stored(Buffer.concat([packed, Buffer.from([0])])), history, `trailing data in ${field}`)
    refuses(stored(deflateRawSync("")), history, `empty ${field}`)
    refuses(stored(data), history)
    refuses(stored(deflateRawSync(Buffer.alloc(1024 * 1024))), history, /^column data exceeds/, field, "unsupported")
  }
  const swapped = base.operations.find(c => c[0] === 0xa5)[1].toString("latin1").replace("Em", "em")
  refuses(join(map(base, c => c[0] === 0xa5 ? pack([0xa5, Buffer.from(swapped, "latin1")]) : c)), history, /^wrong mark name for /)
  refuses(saves["name-bytes"].slice(0, -2) + "06", all.get("name-bytes"), "chunk-checksum")
})

test("a text without marks is the same file here, and a marked one is refused elsewhere", () => {
  const none = chunk(0, Buffer.from([0, 0, 0, 0])).toString("hex")
  const plain = author(create("ab"), "aa", splice(1, 1, "\u{1f4a1}"))
  for (const [history, hex] of [[[], none], [create(""), encode(build(create(""), "1@aa"))], [plain, encode(build(plain, "1-2@aa 4@aa 3@aa"))]]) {
    assert.deepEqual(verifyMarkDocument(hex, history), plainOnly)
    assert.deepEqual(verifyTextDocument(hex, history), plainOnly)
  }
  // An empty range without text still leaves two rows.
  const empty = author(create(""), "aa", mark(0, 0, "b", { bool: true }, "both")), file = encode(build(empty, "1-3@aa"))
  verifyMarkDocument(file, empty)
  refuses(file, create(""), "mark change count")
  refuses(encode(build(create(""), "1@aa")), empty, "mark change count")
  for (const check of [verifyTextDocument, verifyCompressedListCounterDocument]) {
    assert.throws(() => check(file, empty), { kind: "unsupported", message: "column 0x94" }, check.name)
    assert.throws(() => check(saves["typed-none"], all.get("typed-none")), { kind: "unsupported", message: "column 0xa5" }, check.name)
  }
  assert.throws(() => verifyListDocument(file, empty), { kind: "unsupported" })
  for (const hex of [null, "0", "zz", file.toUpperCase(), file + file, file.slice(0, -2), empty[1].bytes]) refuses(hex, empty, undefined, String(hex))
})

test("a fault in the schedule is never blamed on the save", () => {
  const { history, doc } = example("expired-linked"), hex = encode(doc)
  const at = history.findIndex(tx => tx.ops[0].action === "markBegin"), { ops: [begin, end] } = history[at]
  const ops = (...ops) => history.with(at, { ...history[at], ops })
  for (const [wrong, message] of [
    [ops(begin), /the end of each mark after its begin/],
    [ops({ ...end, id: begin.id }, { ...end }), /the end of each mark after its begin/],
    [ops(begin, { ...begin, id: end.id }), /the end of each mark after its begin/],
    [ops({ ...begin, name: "" }, end), /a mark name/],
    [ops({ ...begin, name: undefined }, end), /a mark name/],
    [ops({ ...begin, name: "\ud800" }, end), /a mark name/],
    [ops({ ...begin, value: undefined }, end), /null, a boolean or a string/],
    [ops({ ...begin, value: { int: "1" } }, end), /null, a boolean or a string/],
    [ops({ ...begin, value: { str: "\ud800" } }, end), /null, a boolean or a string/],
    [ops({ ...begin, value: { bool: true, str: "" } }, end), /null, a boolean or a string/],
    [ops({ ...begin, expand: undefined }, end), /an expand flag/],
    [ops(begin, { ...end, expand: "after" }), /an expand flag/],
    [ops(begin, { ...end, name: "bold" }), /an end without a name or value/],
    [ops({ ...begin, elem: "99@aa" }, end), /one tree of insertions/],
    [ops({ ...begin, pred: ["3@aa"] }, end), /only insertions and deletions/],
    [ops(begin, { ...end, object: "2@aa" }), /an operation on the text/],
    [history.map(tx => ({ ...tx, ops: tx.ops.map(op => op.action === "del" ? { ...op, elem: begin.id, pred: [begin.id] } : op) })), /a deletion of one scalar/],
  ]) assert.throws(() => verifyMarkDocument(hex, wrong), error => message.test(error.message) && error.kind === undefined, String(message))
})
