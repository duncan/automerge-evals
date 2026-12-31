import assert from "node:assert/strict"
import test from "node:test"
import { inspectFile } from "../runner/format.js"
import { registerVectors } from "../runner/register-vectors.js"

const vectors = registerVectors(42)
const byId = Object.fromEntries(vectors.map(v => [v.id, v]))
const t = { bool: true }, f = { bool: false }, n = { null: null }

test("seed 42 register tips pin the entire dependency histories", () => {
  assert.equal(vectors.length, 9)
  assert.deepEqual(Object.fromEntries(vectors.map(v => [v.id, v.resolved.observation.heads[0]])), {
    "distinct-keys": "6429b88cad280b9eec2bcc2bb19684472d53dbf3e90e591ecb35068880637549",
    "different-values": "f643491be568be819048464f949088f66216814f26a52ffcc0ae77e5ac336574",
    "different-delete": "aed9cb440eb5760e2b1ef7765fb72899b277c73398c18fdc0da2b4317b0f5376",
    "equal-values": "eec1196548df6b77156d851b3ebeb73a469ee9fcd1e150e05a04e6bc5124b8b0",
    "delete-put": "665232b629b370206e65408bd3a2ff82e70898ad28f5f5be4b565b5b58fc8593",
    "both-delete": "ae386109c2687ac7950edce370e3d6c4a5247b784226f74d9742b7b007e3f28d",
    "counter-gap": "78391d4408481cc7f6d220263eb7b5e43ae555d2eb9bb6cc6b32dda7cd290879",
    "resume-winner": "10816c1baa8efa5a97f546e61fa63c461f880a8770b0fc2ca923edb3c0991046",
    "seeded-42": "5c855e3ddacdab44f93ed54fc423f07c74fa80e6070f88ede5c44d206891e479",
  })
})

test("each cut has just its reachable changes, exact actor map and immediate dependencies", () => {
  for (const v of vectors) {
    const [b, l, r, end] = v.transactions
    const tips = [l.hash, r.hash].sort()
    assert.deepEqual(v.transactions.map(op => op.deps), [[], [b.hash], [b.hash], tips])
    assert.equal(end.actor, v.actor)
    assert.equal(end.start, Math.max(l.start, r.start) + 1)
    assert.deepEqual(v.resolve, [end.action === "del" ? ["del", [end.key]] : ["put", [end.key], end.value]])
    const [base, left, right, final] = v.resolved.batch
    function check(cut, ops, batch, heads) {
      assert.deepEqual(cut.batch, batch)
      const { state, conflicts } = cut.observation
      assert.deepEqual(cut.observation, {
        state, objects: {}, conflicts, heads,
        graph: Object.fromEntries(ops.map(op => [op.hash, op.deps])),
        actors: Object.fromEntries(ops.map(op => [op.hash, op.actor])),
      })
      if (cut !== v.joined) assert.deepEqual(conflicts, {})
    }
    check(v.base, [b], [base], [b.hash])
    check(v.left, [b, l], [base, left], [l.hash])
    check(v.right, [b, r], [base, right], [r.hash])
    check(v.joined, [b, l, r], [base, left, right], tips)
    check(v.resolved, [b, l, r, end], [base, left, right, final], [end.hash])
  }
})

test("individual type 1 chunks encode the reported operations and predecessor columns", () => {
  for (const v of vectors) {
    v.transactions.forEach((op, i) => {
      const hex = v.resolved.batch[i]
      assert.match(hex, /^856f4a83[0-9a-f]{8}01(?:[0-9a-f]{2})+$/)
      const { broken, chunks } = inspectFile(Buffer.from(hex, "hex"))
      assert.deepEqual(broken, new Set())
      const { columns, ...header } = chunks[0]
      assert.equal(chunks.length, 1)
      assert.deepEqual(header, { kind: "change", actor: op.actor, seq: v.id === "resume-winner" && i === 3 ? 2 : 1, deps: op.deps, hash: op.hash, trailing: 0 })
      assert.deepEqual(columns.get(21), [Buffer.from(op.key).toString("hex")])
      assert.deepEqual(columns.get(66), [op.action === "del" ? 3 : 1])
      assert.deepEqual(columns.get(86), [op.value?.bool === undefined ? 0 : op.value.bool ? 2 : 1])
      assert.deepEqual(columns.get(112), [op.pred.length])
      const others = op.pred.map(id => id.split("@")[1]).filter(actor => actor !== op.actor).sort()
      assert.deepEqual(columns.get(113).map((slot, j) => `${columns.get(115)[j]}@${[op.actor, ...others][slot]}`), op.pred)
    })
  }
})

test("concurrent keys commute; resolving one leaves the other alone", () => {
  const v = byId["distinct-keys"]
  assert.deepEqual(v.left.observation.state, { base: n, a: f })
  assert.deepEqual(v.right.observation.state, { base: n, b: n })
  assert.deepEqual(v.joined.observation.state, { base: n, a: f, b: n })
  assert.deepEqual(v.joined.observation.conflicts, {})
  assert.deepEqual(v.transactions[3].pred, ["2@bb00"])
  assert.deepEqual(v.resolved.observation.state, { base: n, a: t, b: n })
})

test("prefix tie-break and numeric counter order choose opposite winners", () => {
  const tie = byId["different-values"]
  assert.deepEqual(tie.joined.observation.state, { base: n, "a/~": f })
  assert.deepEqual(tie.joined.observation.conflicts, { "/a~1~0": { "2@bb": n, "2@bb00": f } })
  assert.deepEqual(tie.transactions[3].pred, ["2@bb", "2@bb00"])
  assert.deepEqual(tie.resolve, [["put", ["a/~"], t]])
  assert.deepEqual(tie.resolved.observation.state, { base: n, "a/~": t })
  const gap = byId["counter-gap"]
  assert.deepEqual(gap.joined.observation.state, { base: n, x: f })
  assert.deepEqual(gap.joined.observation.conflicts, { "/x": { "2@bb00": n, "10@bb": f } })
  assert.deepEqual(gap.transactions[3].pred, ["2@bb00", "10@bb"])
  assert.equal(gap.transactions[3].start, 11)
})

test("deleting a conflict targets both operations even when their values agree", () => {
  for (const id of ["different-delete", "equal-values"]) {
    const v = byId[id]
    assert.deepEqual(v.joined.observation.conflicts, { "/x": { "2@bb00": t, "2@bb": id === "equal-values" ? t : f } })
    assert.deepEqual(v.transactions.map(op => op.pred), [[], ["1@aa"], ["1@aa"], ["2@bb", "2@bb00"]])
    assert.deepEqual(v.resolve, [["del", ["x"]]])
    assert.deepEqual(v.resolved.observation.state, {})
  }
})

test("deletes remove the base assignment but are not candidates or predecessors", () => {
  for (const id of ["delete-put", "both-delete"]) {
    const v = byId[id]
    assert.deepEqual(v.left.observation.state, {})
    assert.deepEqual(v.joined.observation.state, id === "delete-put" ? { x: f } : {})
    assert.deepEqual(v.joined.observation.conflicts, {})
    assert.deepEqual(v.transactions[3].pred, id === "delete-put" ? ["2@bb"] : [])
    assert.deepEqual(v.resolved.observation.state, { x: t })
  }
})

test("seeded keys and resolving actor vary reproducibly within the 31-bit seed domain", () => {
  assert.deepEqual(registerVectors(42), vectors)
  const other = registerVectors(0).at(-1)
  assert.notEqual(other.actor, vectors.at(-1).actor)
  assert.notEqual(other.transactions[1].key, vectors.at(-1).transactions[1].key)
  assert.equal(registerVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => registerVectors(seed), RangeError)
})

test("actor byte order differs from length and author-first table order", () => {
  const v = byId["resume-winner"]
  assert.deepEqual(v.joined.observation.state, { x: f })
  assert.deepEqual(v.joined.observation.conflicts, { "/x": { "2@0100": t, "2@02": f } })
  const resolution = v.transactions[3]
  assert.equal(resolution.actor, "02")
  assert.equal(resolution.seq, 2)
  assert.deepEqual(resolution.pred, ["2@0100", "2@02"])
  const [{ columns }] = inspectFile(Buffer.from(v.resolved.batch[3], "hex")).chunks
  assert.deepEqual(columns.get(113), [1, 0])
  assert.deepEqual(v.resolved.observation.state, { x: n })
})
