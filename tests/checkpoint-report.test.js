import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { checkReport } from "../runner/checkpoint-report.js"
import { exchangeRoute } from "../runner/exchange.js"
import { exchangeVectors } from "../runner/exchange-vectors.js"
import { chunk, documentBody } from "../runner/format.js"
import { registerVectors, persistenceVectors } from "../runner/register-vectors.js"

// Synthetic schedules only; no installed adapters or recorded output needed.
const refs = { rust: "a".repeat(40), javascript: "b".repeat(40) }
const product = { adapter: "example", version: "1.0" }
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const check = (report, exitCode, options) => checkReport(report, { suite: report.suite, ...product, ...refs, exitCode, ...options })
function report(suite, vectors, capabilities, status) {
  const evidence = { ...refs, vectors }
  return { format: 1, scope: "scheduled-inputs-only", suite, ...product, seed: 42, capabilities,
    evidence, evidenceSha256: digest(evidence), status, results: [] }
}
function tamper(original, code, changes) {
  for (const change of changes) {
    const copy = structuredClone(original)
    change(copy)
    assert.throws(() => check(copy, code), String(change))
  }
}
function registers() {
  const vectors = registerVectors(42)
  const r = report("registers", vectors, ["register-root-bool@1"], "passed")
  for (const v of vectors) for (const first of ["left", "right"]) for (const role of ["rust", "javascript"]) {
    const common = { id: v.id, first, status: "passed", delta: v.resolved.batch[3] }
    r.results.push({ ...common, writer: "candidate", reader: role }, { ...common, writer: role, reader: "candidate" })
  }
  return { ...r, passed: 72, scheduled: 72 }
}

test("bind checkpoint identity, capabilities, scheduled vectors and digest, even when rehashed", () => {
  const r = registers()
  check(r, 0)
  assert.throws(() => check(r, 1))
  for (const mismatch of [{ suite: "unknown" }, { adapter: "other" }, { version: "1.1" }, { rust: refs.javascript },
    { javascript: refs.rust }]) assert.throws(() => check(r, 0, mismatch))
  tamper(r, 0, [x => x.format++, x => x.scope = "all", x => x.seed++, x => x.error = "unexpected",
    x => x.capabilities = [], x => x.capabilities.push("bad"), x => x.capabilities.push(x.capabilities[0]),
    x => x.evidenceSha256 = "0".repeat(64), x => {
      x.evidence.vectors.at(-1).resolved.batch[3] = "00"
      for (const result of x.results.slice(-8)) result.delta = "00"
      x.evidenceSha256 = digest(x.evidence)
    }])
})

test("require all register routes, exact resolution bytes, counts and honest failure", () => {
  const r = registers()
  tamper(r, 0, [x => x.results.reverse(), x => x.results[1] = x.results[0], x => x.results[5].first = "left",
    x => x.results[0].delta = x.results[8].delta, x => x.results[0].stage = "candidate:open",
    x => x.passed--, x => x.scheduled++, x => { x.results.pop(); x.scheduled--; x.passed-- }])
  r.status = "failed"
  assert.throws(() => check(r, 1))
  r.passed--
  const first = r.results[0]
  delete first.delta
  Object.assign(first, { status: "failed", stage: "rust:return", error: "apply: request rejected" })
  check(r, 1)
  tamper(r, 1, [x => x.results[0].stage = "candidate:return", x => delete x.results[0].error,
    x => x.results.pop(), x => x.results[0].status = "infrastructure-error"])
})

test("unsupported, hello and reference failures cannot claim scores", () => {
  const r = report("register-documents", persistenceVectors(42), ["register-root-bool@1"], "unsupported")
  check(r, 1)
  tamper(r, 1, [x => x.passed = 0, x => x.results.push({}), x => delete x.capabilities,
    x => x.capabilities.push("register-document-root-bool@1"), x => delete x.evidence])
  delete r.capabilities
  Object.assign(r, { status: "failed", error: "hello: invalid reply" })
  check(r, 1)
  r.status = "infrastructure-error"
  check(r, 2)
  r.capabilities = ["core@1", "changes@1", "conflicts@1", "binary@1"]
  r.error = "rust reference unavailable: spawn: cannot start adapter"
  check(r, 2)
  tamper(r, 2, [x => delete x.error, x => delete x.evidence, x => x.scheduled = 72, x => x.capabilities.pop()])
})

test("exchange verifies steps and each save even before an interrupted route", async () => {
  const vectors = exchangeVectors(42)
  const r = report("exchange", vectors, ["exchange-root-bool@1"], "infrastructure-error")
  const [v] = vectors
  const { id, prefixes } = v
  const route = ["document", "document", "document"]
  const outcome = await exchangeRoute({}, v, route, async (_, visit) => {
    let i
    return visit({ capabilities: ["core@1", "binary@1", "changes@1"], call({ op, data, since }) {
      if (op === "load") i = prefixes.findIndex(p => p.document === data)
      if (op === "edit" || op === "apply") i++
      if (op === "inspect") return prefixes[i].observation
      if (op === "changes") return prefixes[i].batch.slice(since.length ? -1 : 0)
      if (op === "save") return prefixes[i].document
      return null
    } })
  })
  assert.equal(outcome.status, "passed")
  r.results.push({ id, route, ...outcome }, { id, route: ["document", "document", "batch"], status: r.status,
    stage: "candidate:open", steps: ["candidate:open"], saves: {}, session: "candidate", error: "hello: version mismatch" })
  check(r, 2)
  tamper(r, 2, [x => x.results[0].steps.pop(), x => x.results[0].saves["candidate:J"] = prefixes[1].document,
    x => delete x.results[0].saves["javascript:R"], x => x.results[1].session = "rust", x => x.results[1].route.reverse(),
    x => x.results[1].steps.push("candidate:document"), x => x.results.pop(), x => x.scheduled = 32])
})

// The first document vector has distinct keys and two successive edits to a.
function save(v, key) {
  const n = v[key].batch.length
  const actors = ["aa", "bb", "bb00", "dd", "ee"].slice(0, n)
  const changes = v.transactions.slice(0, n).map(t => ({ actor: actors.indexOf(t.actor), seq: t.seq, maxOp: t.start,
    deps: t.deps.map(hash => v.transactions.findIndex(other => other.hash === hash)) }))
  const rows = [
    { key: "a", id: [2, 2], meta: 1, links: n > 3 ? [[3, 3]] : [] },
    { key: "a", id: [3, 3], meta: 2, links: n > 4 ? [[4, 4]] : [] },
    { key: "a", id: [4, 4], meta: 1 },
  ].slice(0, n - 2)
  rows.push({ key: "b", id: [1, 2], meta: 0 }, { key: "base", id: [0, 1], meta: 0 })
  return chunk(0, documentBody(changes, rows, { actors, heads: v[key].observation.heads, index: [] })).toString("hex")
}

test("register documents retain the failed witness, verify prior saves, stop at infrastructure error", () => {
  const vectors = persistenceVectors(42)
  const r = report("register-documents", vectors, ["register-root-bool@1", "register-document-root-bool@1"], "infrastructure-error")
  const [v] = vectors
  const saves = Object.fromEntries(["joined", "resolved", "continued"].map(key => [key, save(v, key)]))
  const base = { id: v.id, first: "left", writer: "candidate", reader: "rust" }
  r.scheduled = 72
  r.results.push({ ...base, status: "passed", saves },
    { ...base, writer: "rust", reader: "candidate", status: "failed", saves: { joined: saves.joined, resolved: saves.joined },
      stage: "candidate:resolve:resolved:witness", error: "register actors" },
    { ...base, reader: "javascript", status: r.status, saves: {}, stage: "candidate:initial:hello", error: "hello: version mismatch" })
  check(r, 2)
  tamper(r, 2, [x => x.results[0].saves.continued = saves.resolved, x => x.results[0].saves.extra = saves.joined,
    x => x.results[1].saves.joined = "00", x => x.results[1].saves.resolved = saves.resolved,
    x => x.results[2].saves.joined = saves.joined, x => delete x.scheduled, x => x.passed = 1])
})
