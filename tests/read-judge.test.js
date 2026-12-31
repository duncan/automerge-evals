import assert from "node:assert/strict"
import { test } from "node:test"
import { judgeReadReply, verifyReadVector } from "../runner/read-judge.js"
import { readVectors } from "../runner/read-vectors.js"

const vectors = readVectors()
const find = (id, route = "batch") => vectors.find(v => v.id === id && v.route === route)
const wire = value => JSON.parse(JSON.stringify(value))
function success({ observation, trace }, mode) {
  return wire({ ok: mode ? { observation, trace } : { observation } })
}
const refuse = kind => ({ kind, error: "reader-specific diagnostic" })

function fails(vector, mode, reply) {
  const result = judgeReadReply(vector, mode, reply)
  assert.equal(result.status, "failed")
  assert.deepEqual(wire(result), result)
  assert.ok(result.error || result.path)
  return result
}

test("preflight both routes and distinguish successful reads from confirmed controls in both modes", () => {
  for (const vector of vectors) {
    verifyReadVector(vector)
    for (const mode of [false, true]) {
      if (vector.expected === "valid") {
        assert.deepEqual(judgeReadReply(vector, mode, success(vector, mode)), { status: "passed" })
        fails(vector, mode, success(vector, !mode))
      } else {
        const reply = refuse(vector.expected)
        assert.deepEqual(judgeReadReply(vector, mode, reply), { status: "control-confirmed" })
        fails(vector, mode, { ...reply, error: "" })
        fails(vector, mode, { ...reply, ...success(find("empty"), mode) })
      }
    }
  }
})

test("preflight blocks mismatched bytes, evidence, control kinds and malformed requests", () => {
  for (const route of ["batch", "document"]) {
    const original = find("original", route), damaged = find("bad-checksum", route)
    const retag = find("retag", route)
    assert.throws(() => verifyReadVector({ ...original, data: retag.data }), /difference.*observation/)
    assert.throws(() => verifyReadVector({ ...original, trace: retag.trace }), /difference.*trace/)
    assert.throws(() => verifyReadVector({ ...original, data: damaged.data }), /expected valid/)
    assert.throws(() => verifyReadVector({ ...damaged, data: original.data }), /expected invalid/)
    assert.throws(() => verifyReadVector({ ...damaged, expected: "unsupported" }), /expected unsupported/)
    assert.throws(() => verifyReadVector({ ...damaged, data: null }), /readRequest invalid/)
  }
})

test("a decoder fault cannot confirm an invalid control", () => {
  const vector = find("bad-checksum")
  const data = [...vector.data]
  const fault = Error("decoder fault")
  data[Symbol.iterator] = () => { throw fault }
  assert.throws(() => verifyReadVector({ ...vector, data }), error => error === fault)
})

test("empty-only and always-reject readers earn no nonempty reads; wrong refusals never confirm", () => {
  for (const vector of vectors) {
    for (const mode of [false, true]) {
      if (vector.id !== "empty") fails(vector, mode, success(find("empty"), mode))
      for (const kind of ["invalid", "unsupported"]) {
        if (kind !== vector.expected) {
          const result = fails(vector, mode, refuse(kind))
          assert.equal(result.expected, vector.expected)
          assert.equal(result.actual, kind)
        }
      }
      fails(vector, mode, { error: "invalid" })
    }
  }
})

test("raw observations preserve tags, actors, direct edges, every tip and optional fields", () => {
  const vector = find("fork-left")
  const [first, second] = vector.observation.heads
  const check = (field, mutate) => {
    const reply = success(vector, false)
    mutate(reply.ok.observation)
    const result = fails(vector, false, reply)
    assert.ok(result.path.startsWith(`$/ok/observation/${field}`), result.path)
  }
  check("state", o => { delete o.state.n })
  check("state", o => { o.state.f = { null: null } })
  check("actors", o => { o.actors[first] = o.actors[second] })
  check("graph", o => { o.graph[first] = [second] })
  check("graph", o => { delete o.graph[second] })
  check("heads", o => { o.heads.pop() })
  check("heads", o => { o.heads[1] = "f".repeat(64) })
  check("heads", o => o.heads.reverse())
  check("marks", o => { o.marks = {} })
})

test("dependency order matters independently in the raw graph and trace", () => {
  const vector = find("connected")
  const [join] = vector.observation.heads
  const plain = success(vector, false)
  plain.ok.observation.graph[join].reverse()
  assert.equal(fails(vector, false, plain).path, `$/ok/observation/graph/${join}/0`)
  const traced = success(vector, true)
  traced.ok.trace[join].deps.reverse()
  assert.equal(fails(vector, true, traced).path, `$/ok/trace/${join}/deps/0`)
})

test("correct document observation cannot mask swapped trace metadata, IDs or chunks", () => {
  const vector = find("chain", "document")
  const [base, next] = Object.keys(vector.trace)
  const check = (field, mutate) => {
    const reply = success(vector, true)
    mutate(reply.ok.trace[base], reply.ok.trace[next])
    assert.deepEqual(reply.ok.observation, vector.observation)
    const result = fails(vector, true, reply)
    assert.equal(result.path, `$/ok/trace/${base}/${field}`)
    assert.notDeepEqual(result.expected, result.actual)
  }
  for (const field of ["actor", "start", "maxOp", "bytes"]) {
    check(field, (a, b) => { [a[field], b[field]] = [b[field], a[field]] })
  }
  check("ops/0/id", ({ ops }) => { [ops[0].id, ops[1].id] = [ops[1].id, ops[0].id] })
  check("ops/0/id", ({ ops }) => ops.reverse())
  check("time", a => { a.time = "-9007199254740993" })
  check("message", a => { a.message = "c3a9" })
  check("suffix", a => { a.suffix = "ff" })
})
