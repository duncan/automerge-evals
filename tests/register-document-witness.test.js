import { test } from "node:test"
import assert from "node:assert/strict"
import { changeBody, changeHash, chunk, documentBody } from "../runner/format.js"
import { reconstructDocument } from "../runner/read-reconstruction.js"
import { verifyRegisterDocument } from "../runner/register-document-witness.js"
import { registerVectors } from "../runner/register-vectors.js"

const vector = registerVectors(42).find(v => v.id === "equal-values")
const joined = vector.transactions.slice(0, 3)
const resolved = vector.transactions.slice(0, 4)
const encode = ({ changes, ops, ...options }) => chunk(0, documentBody(changes, ops, options)).toString("hex")
const replace = (spec, bytes) => columns => columns.map(c => c[0] === spec ? [spec, Buffer.from(bytes)] : c)

// False is replaced concurrently by two true assignments. The final delete
// exists in history and as two links, not as a fourth assignment.
function example(deleteBoth = true) {
  const changes = [
    { actor: 0, seq: 1, maxOp: 1 },
    { actor: 2, seq: 1, maxOp: 2, deps: [0] },
    { actor: 1, seq: 1, maxOp: 2, deps: [0] },
  ]
  const actors = ["aa", "bb", "bb00"]
  if (deleteBoth) {
    changes.push({ actor: 3, seq: 1, maxOp: 3, deps: [2, 1] })
    actors.push("dd")
  }
  const ops = [
    { key: "x", id: [0, 1], meta: 1, links: [[1, 2], [2, 2]] },
    { key: "x", id: [1, 2], meta: 2, links: deleteBoth ? [[3, 3]] : [] },
    { key: "x", id: [2, 2], meta: 2, links: deleteBoth ? [[3, 3]] : [] },
  ]
  const heads = deleteBoth ? [resolved[3].hash] : [joined[1].hash, joined[2].hash].sort()
  const index = heads.map(h => resolved.findIndex(tx => tx.hash === h))
  return { actors, changes, ops, heads, index }
}

test("sibling permutation, optional head indices and alternative document RLE", () => {
  for (const deleteBoth of [true, false]) {
    const doc = example(deleteBoth)
    const check = () => assert.equal(verifyRegisterDocument(encode(doc), deleteBoth ? resolved : joined), undefined)
    check()
    assert.throws(() => reconstructDocument(encode(doc)), { kind: "unsupported", message: /column 0x81/ })
    ;[doc.changes[1], doc.changes[2]] = [doc.changes[2], doc.changes[1]]
    if (!deleteBoth) doc.index.reverse()
    check()
    doc.index = []
    doc.edit = replace(0x42, [0x7d, 1, 1, 1])
    check()
  }
})

test("resuming a delete actor after the register became absent", () => {
  const next = { actor: "dd", seq: 2, start: 4, deps: [resolved[3].hash] }
  const hash = changeHash(changeBody([{ key: "x", meta: 0 }], next))
  const transactions = [...resolved, { ...next, hash, key: "x", action: "put", value: { null: null }, pred: [] }]
  const doc = example()
  doc.changes.push({ actor: 3, seq: 2, maxOp: 4, deps: [3] })
  doc.ops.push({ key: "x", id: [3, 4], meta: 0 })
  doc.heads = [hash]
  doc.index = [4]
  verifyRegisterDocument(encode(doc), transactions)
  doc.changes[4].seq = 1
  assert.throws(() => verifyRegisterDocument(encode(doc), transactions), /duplicate/)
})

test("joined heads must be complete; indices, if supplied, identify each exact tip", () => {
  const doc = example(false)
  for (const index of [doc.index.toReversed(), doc.index.slice(0, 1), [...doc.index, 0], [0, 9]]) {
    assert.throws(() => verifyRegisterDocument(encode({ ...doc, index }), joined), { kind: "invalid" })
  }
  doc.heads.pop()
  doc.index = []
  assert.throws(() => verifyRegisterDocument(encode(doc), joined), /head-hash/)
})

test("rechecksummed documents cannot hide changed history, assignments or successor edges", () => {
  for (const [reason, mutate, kind = "invalid"] of [
    [/head-hash/, d => { d.heads[0] = d.heads[0].slice(0, 8) + "00".repeat(28) }],
    [/head index/, d => { d.index = [2] }],
    [/duplicate/, d => { d.changes[2].actor = 2 }],
    [/unknown/, d => { d.changes[3].seq++ }],
    [/maximum/, d => { d.changes[3].maxOp++ }],
    [/dependencies/, d => { d.changes[3].deps = [0, 2] }],
    [/dependency/, d => { d.changes[1].deps = [2] }],
    [/time/, d => { d.editChanges = replace(0x23, [3, 0, 0x7f, 1]) }, "unsupported"],
    [/suffix/, d => { d.editChanges = replace(0x56, [4, 0]) }, "unsupported"],
    [/assignment/, d => { d.ops[0].meta = 0 }],
    [/assignment/, d => { d.ops[1].action = 3 }],
    [/key/, d => { d.ops[1].key = "y" }],
    [/put/, d => { d.ops[1].id[1]++ }],
    [/put/, d => { d.ops[1].id[0]++ }],
    [/put count/, d => { d.ops.push({ key: "x", id: [3, 3], action: 3, meta: 0 }) }],
    [/successor count/, d => { d.ops[1].links.pop() }],
    [/successors/, d => { d.ops[0].links[0] = [2, 2] }],
    [/successors/, d => { d.ops[2].links[0] = [3, 2] }],
    [/successor actor/, d => { d.ops[1].links[0] = [4, 3] }],
    [/extra successor/, d => { d.edit = replace(0x81, [0x7b, 1, 2, 3, 3, 1]) }],
    [/successor counter/, d => { d.edit = replace(0x83, [0x7d, 2, 0, 1]) }],
    [/successor count/, d => { d.edit = replace(0x81, [0x80, 0x40, 0]) }, "unsupported"],
  ]) {
    const doc = example()
    mutate(doc)
    assert.throws(() => verifyRegisterDocument(encode(doc), resolved), { kind, message: reason })
  }
})

test("framing failures are input errors; internal failures escape unchanged", () => {
  const hex = encode(example())
  for (const data of [null, hex.slice(1), hex + hex, hex.slice(0, -2) + "00"]) {
    assert.throws(() => verifyRegisterDocument(data, resolved), { kind: "invalid" })
  }
  const bug = Error("internal")
  const broken = new Proxy(resolved, { get() { throw bug } })
  assert.throws(() => verifyRegisterDocument(hex, broken), e => e === bug && !e.kind)
})
