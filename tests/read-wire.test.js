import { test } from "node:test"
import assert from "node:assert/strict"
import { validateReadExchange } from "../runner/read-wire.js"
import { read, root, validate } from "../runner/schema.js"

const { payload, observation } = read(root + "fixtures/atomic-02-null-bool.json")
const [hash] = observation.heads
const change = {
  actor: "aa", seq: "1", deps: [], start: "1", maxOp: "3", time: "0", message: "", suffix: "",
  ops: ["n", "f", "t"].map((key, i) => ({
    id: `${i + 1}@aa`, object: "_root", key, value: observation.state[key], pred: [],
  })),
  bytes: payload.changes[0],
}
const trace = { [hash]: change }
const document = { op: "readDocument", data: payload.document, trace: false }
const batch = { op: "readBatch", data: payload.changes, trace: true }
const plain = { ok: { observation } }
const traced = { ok: { observation, trace } }
const invalid = { error: "bad input", kind: "invalid" }

test("read capabilities fit v2 hello without core; extension envelopes stay out of v2 operations", () => {
  const capabilities = ["read-root-bool@1", "trace-root-bool@1"]
  validate("reply", { ok: { protocol: 2, version: "test", capabilities } })
  validate("reply", { error: "bad input" })
  validate("reply", { ok: observation })
  for (const request of [document, batch]) assert.throws(() => validate("request", request), /request invalid/)
  for (const reply of [plain, traced, invalid]) assert.throws(() => validate("reply", reply), /reply invalid/)
})

test("both stateless reads accept either trace mode, including empty history", () => {
  for (const request of [document, batch]) {
    validateReadExchange({ ...request, trace: false }, plain)
    validateReadExchange({ ...request, trace: true }, traced)
    for (const kind of ["invalid", "unsupported"]) validateReadExchange(request, { ...invalid, kind })
  }
  const empty = read(root + "fixtures/atomic-01-empty.json")
  validateReadExchange({ ...batch, data: [] }, { ok: { observation: empty.observation, trace: {} } })
  assert.throws(() => validateReadExchange(batch, plain), /trace presence/)
  assert.throws(() => validateReadExchange(document, traced), /trace presence/)
})

test("read requests require the right data shape, explicit mode and no handle", () => {
  for (const request of [
    { op: document.op, data: document.data }, { ...batch, trace: 1 }, { ...document, doc: "a" },
    { ...batch, op: "apply" }, { ...document, data: [] }, { ...batch, data: document.data },
    { ...document, data: "" }, { ...batch, data: [""] }, { ...batch, data: ["aa", "FF"] }, { ...document, data: "a" },
  ]) assert.throws(() => validate("readRequest", request), /readRequest invalid/)
})

test("read replies reject ambiguous, legacy and incomplete envelopes", () => {
  for (const reply of [
    { ...invalid, ...plain }, { ...plain, kind: "invalid" }, { ...invalid, kind: "other" },
    { error: "bad input" }, { kind: "unsupported" }, { error: 1, kind: "invalid" }, { ok: observation },
    { ok: { trace } }, { ok: { observation: {} } }, { ok: { observation, trace: null } }, { ok: { observation, doc: "a" } },
  ]) assert.throws(() => validate("readReply", reply), /readReply invalid/)
})

test("trace wire format preserves signed decimal time, raw metadata and tagged assignments", () => {
  const check = (patch) => validate("readTrace", { [hash]: { ...change, ...patch } })
  check({ time: "-9007199254740993", message: "c3a9", suffix: "00ff" }) // Shape only, outside the profile.
  assert.throws(() => validate("readTrace", { aa: change }), /readTrace invalid/)
  for (const field of Object.keys(change)) {
    const incomplete = { ...change }
    delete incomplete[field]
    assert.throws(() => validate("readTrace", { [hash]: incomplete }), /readTrace invalid/)
  }
  for (const patch of [
    { actor: "AA" }, { hash }, { seq: 1 }, { seq: "0" }, { start: "01" }, { maxOp: "-1" },
    { deps: [hash, hash] }, { deps: ["aa"] }, { time: "-0" }, { time: 0 }, { message: "é" },
    { suffix: "f" }, { bytes: "" }, { bytes: "FF" }, { ops: [] },
  ]) assert.throws(() => check(patch), /readTrace invalid/)
  for (const patch of [
    { id: "1" }, { object: "1@aa" }, { key: "" }, { pred: ["1@aa"] }, { value: null }, { value: true },
    { value: { bool: 0 } }, { value: { int: "0" } }, { value: { null: null, bool: false } }, { action: "set" },
  ]) assert.throws(() => check({ ops: [{ ...change.ops[0], ...patch }] }), /readTrace invalid/)
})
