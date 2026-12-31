// Offline consistency checks, not authentication: a report cannot prove that
// a particular executable ran. Derive the schedule independently of results.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { validate } from "./schema.js"
import { exchangeVectors } from "./exchange-vectors.js"
import { verifySave } from "./exchange.js"
import { registerVectors, persistenceVectors } from "./register-vectors.js"
import { verifyRegisterDocument } from "./register-document-witness.js"
import { putVectors } from "./put-vectors.js"

const documentCaps = [["register-root-bool@1", "register-document-root-bool@1"],
  ["core@1", "binary@1", "changes@1", "conflicts@1"]]
const suites = {
  exchange: [exchangeVectors, ["exchange-root-bool@1"], ["core@1", "binary@1", "changes@1"]],
  registers: [registerVectors, ["register-root-bool@1"], ["core@1", "changes@1", "conflicts@1"]],
  "register-documents": [persistenceVectors, ...documentCaps],
  "repeat-put": [putVectors, [...documentCaps[0], "register-repeat-put@1"], documentCaps[1]],
}
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const nonempty = value => typeof value === "string" && value.trim().length > 0
const stages = (name, ...steps) => steps.map(step => `${name}:${step}`)

function schedule(suite, vectors) {
  const routes = []
  for (const vector of vectors) {
    const { id } = vector
    if (suite === "exchange") {
      for (let i = 0; i < 8; i++) {
        const route = [4, 2, 1].map(bit => i & bit ? "batch" : "document")
        routes.push({ vector, identity: { id, route } })
      }
    } else {
      const variants = suite === "repeat-put"
        ? [{ carrier: "changes" }, { carrier: "document" }] : [{ first: "left" }, { first: "right" }]
      for (const variant of variants) for (const role of ["rust", "javascript"]) {
        for (const [writer, reader] of [["candidate", role], [role, "candidate"]]) {
          routes.push({ vector, identity: { id, ...variant, writer, reader } })
        }
      }
    }
  }
  return routes
}

function exchangeSteps([h, s, j]) {
  const capture = label => stages(label, "inspect", "batch", "delta", "save")
  const author = (role, carrier) => [...stages(role, "open", carrier, "import", "edit"), ...capture(role + ":edit")]
  const reopen = (role, sources) => sources.flatMap(source =>
    stages(`${role}:reopen:${source}`, "open", "document", "import", "exit"))
  return [
    ...author("candidate", h), ...author("javascript", s), "candidate:apply-J", ...capture("candidate:J"),
    ...author("rust", j), "candidate:apply-R", ...capture("candidate:R"), "javascript:apply-R", ...capture("javascript:R"),
    "rust:exit", "javascript:exit", "candidate:exit",
    ...reopen("candidate", ["candidate:edit", "candidate:J", "javascript:edit", "rust:edit"]),
    ...reopen("rust", ["candidate:edit", "candidate:J", "candidate:R"]),
  ]
}

function exchangePayload(result, { route }, vector, passed) {
  const all = exchangeSteps(route)
  const stop = passed ? all.length : all.indexOf(result.stage)
  assert(stop >= 0, "unexpected exchange stage")
  const steps = all.slice(0, stop + 1)
  const payload = { steps, saves: {} }
  if (!passed && Object.hasOwn(result, "session")) {
    // A still-open parent can die while a nested peer is running.
    const { session } = result
    assert(nonempty(session) && steps.includes(session + ":open") && all.indexOf(session + ":exit") >= stop,
      "unexpected exchange session")
    payload.session = session
  }
  // Exchange records each save only after successful reconstruction.
  for (const [label, index] of [["candidate:edit", 1], ["javascript:edit", 2], ["candidate:J", 2],
    ["rust:edit", 3], ["candidate:R", 3], ["javascript:R", 3]]) {
    if (all.indexOf(label + ":save") >= stop) continue
    verifySave(vector.prefixes[index], result.saves[label])
    payload.saves[label] = result.saves[label]
  }
  return payload
}

function registerPayload(result, { writer, reader, first }, vector, passed) {
  if (passed) return { delta: vector.resolved.batch.at(-1) }
  const run = (role, branch, action) => stages(role, "open", "create", "base", branch, "join", "sibling-exports",
    action, "resolution-export", "exit")
  const steps = [...run(writer, first, "resolve"), ...run(reader, first === "left" ? "right" : "left", "return")]
  assert(steps.includes(result.stage), "unexpected register stage")
  return {}
}

const inspect = key => stages(key, "inspect", "changes")
const apply = key => ["apply", ...inspect(key)]
const save = key => stages(key, "save", "witness")
const edit = key => ["edit", ...inspect(key), key + ":delta", ...save(key)]
const open = (role, label, ...work) => stages(`${role}:${label}`, "hello", "reset", ...work, "exit")
const load = (role, label, key, ...work) => open(role, label, "load", ...inspect(key), ...work)

function documentPayload(result, { writer, reader, first }, vector, passed) {
  const steps = [
    ...open(writer, "initial", "create", ...apply("base"), ...apply(first), ...apply("joined"), ...save("joined")),
    ...load(reader, "resolve", "joined", ...edit("resolved")), ...load(writer, "continue", "resolved", ...edit("continued")),
    ...load(reader, "return", "continued"), ...load(writer, "self-joined", "joined"),
    ...load(reader, "self-resolved", "resolved"), ...load(writer, "self-continued", "continued"),
  ]
  const stop = passed ? steps.length : steps.indexOf(result.stage)
  assert(stop >= 0, "unexpected document stage")
  return { saves: checkedSaves(result, steps, stop, ["joined", "resolved", "continued"],
    key => vector.transactions.slice(0, vector[key].batch.length)) }
}

function checkedSaves(result, steps, stop, keys, transactions) {
  const saves = {}
  for (const key of keys) {
    const witness = steps.findIndex(step => step.endsWith(`:${key}:witness`))
    if (witness > stop) break
    const hex = result.saves[key]
    assert(typeof hex === "string" && hex.length <= 8192, "invalid document length")
    validate("hex", hex)
    const check = () => verifyRegisterDocument(hex, transactions(key))
    // Unlike exchange, the failing witness itself is retained for diagnosis.
    if (witness === stop) assert.throws(check, error =>
      result.status === (["invalid", "unsupported"].includes(error.kind) ? "failed" : "infrastructure-error"))
    else check()
    saves[key] = hex
  }
  return saves
}

function putPayload(result, { writer, reader, carrier }, vector, passed) {
  const documents = carrier === "document"
  const after = vector.after.batch.slice(vector.before.batch.length)
  const continued = vector.continued.batch.slice(vector.joined.batch.length)
  const start = ["create", ...apply("before")]
  const put = key => ["edit", key + ":delta", ...inspect(key), ...(documents ? save(key) : [])]
  const selection = after.length ? ["apply"] : []
  const steps = documents ? [
    ...open(reader, "prepare", ...start, ...save("before")),
    ...load(writer, "select", "before", ...put("after")),
    ...load(reader, "join", "after", ...apply("joined"), ...put("continued")),
    ...load(writer, "return", "continued"),
  ] : [
    ...open(writer, "select", ...start, ...put("after")),
    // The reader gets the delayed sibling first; the writer gets it second.
    ...open(reader, "join", ...start, "apply", ...selection, ...inspect("joined"), ...put("continued")),
    ...open(writer, "return", ...start, ...selection, ...inspect("after"), ...apply("joined"), ...apply("continued")),
  ]
  const stop = passed ? steps.length : steps.indexOf(result.stage)
  assert(stop >= 0, "unexpected repeat-put stage")
  const mismatch = !passed && result.error.startsWith("difference at $/delta")
  if (mismatch) assert(result.stage.endsWith(":delta"), "unexpected delta failure stage")
  const keys = documents ? ["before", "after", "continued"] : []
  const payload = { saves: checkedSaves(result, steps, stop, keys, key => vector[key].transactions) }
  for (const [key, expected] of Object.entries({ after, continued })) {
    const at = steps.findIndex(step => step.endsWith(`:${key}:delta`))
    if (at < stop) payload[key] = expected
    // A rejected call leaves no delta; a mismatch retains the actual reply
    // (null if over budget). A matching reply cannot fail comparison.
    if (at !== stop) continue
    if (!Object.hasOwn(result, key)) {
      assert(!mismatch, "missing mismatched delta")
      continue
    }
    const actual = result[key]
    assert(result.status === "failed" && !isDeepStrictEqual(actual, expected), "inconsistent failed delta")
    if (actual === null) {
      // Multi-change or oversized reply: only the comparison path survives.
      assert(result.error === "difference at $/delta/length" || (expected.length && result.error === "difference at $/delta/0"))
    } else {
      assert(Array.isArray(actual) && actual.length <= 1, "invalid delta")
      for (const hex of actual) {
        assert(typeof hex === "string" && hex.length <= 8192, "invalid delta length")
        validate("hex", hex)
      }
      assert.equal(result.error, expected.length === actual.length ? "difference at $/delta/0" : "difference at $/delta/length")
    }
    payload[key] = actual
  }
  return payload
}

function checkRoute(suite, result, { identity, vector }) {
  const { status, stage, error } = result
  const passed = status === "passed"
  const expected = { ...identity, status }
  if (!passed) {
    assert(status === "failed" || status === "infrastructure-error", "unexpected route status")
    assert(nonempty(stage) && nonempty(error) && error.length <= 512, "missing or invalid route diagnostic")
    Object.assign(expected, { stage, error })
  }
  const payload = { exchange: exchangePayload, registers: registerPayload, "register-documents": documentPayload,
    "repeat-put": putPayload }[suite]
  Object.assign(expected, payload(result, identity, vector, passed))
  assert(isDeepStrictEqual(result, expected), `unexpected ${suite} route or payload: ${JSON.stringify(identity)}`)
}

export function checkReport(report, { suite, adapter, version, exitCode, rust, javascript }) {
  assert(Object.hasOwn(suites, suite) && [suite, adapter, version, rust, javascript].every(nonempty), "invalid checkpoint identity")
  const [generate, narrow, core] = suites[suite]
  const { status, capabilities, results, error } = report
  assert(Array.isArray(results), "expected checkpoint results")
  const infrastructure = status === "infrastructure-error"
  assert.equal(exitCode, infrastructure ? 2 : status === "passed" ? 0 : 1, "checkpoint exit code")
  const expected = { format: 1, suite, scope: "scheduled-inputs-only", adapter, version, seed: 42, results, status }
  const finish = () => assert(isDeepStrictEqual(report, expected), "inconsistent checkpoint envelope or counts")

  // Reference setup can fail before evidence is built. Candidate hello can
  // fail after evidence but before capabilities. Neither path scores routes.
  if (!Object.hasOwn(report, "capabilities")) {
    assert(!results.length && nonempty(error) && error.length <= 512, "invalid setup failure")
    expected.error = error
    if (!Object.hasOwn(report, "evidence")) {
      assert(infrastructure, "missing scheduled inputs")
      return finish()
    }
    assert(infrastructure || status === "failed", "missing capabilities")
  }
  const evidence = { rust, javascript, vectors: generate(42) }
  assert(isDeepStrictEqual(report.evidence, evidence), "unexpected scheduled inputs")
  expected.evidence = evidence
  expected.evidenceSha256 = digest(evidence)
  assert.equal(digest(report.evidence), expected.evidenceSha256, "scheduled input serialization")
  if (!Object.hasOwn(report, "capabilities")) return finish()

  validate("hello", { protocol: 2, version, capabilities })
  expected.capabilities = capabilities
  const eligible = [narrow, core].some(required => required.every(cap => capabilities.includes(cap)))
  if (!eligible) {
    assert(status === "unsupported" && !results.length, "ineligible checkpoint")
    return finish()
  }
  if (!results.length) {
    assert(infrastructure && nonempty(error), "missing checkpoint routes")
    expected.error = error
    return finish()
  }

  const routes = schedule(suite, evidence.vectors)
  assert(results.length <= routes.length, "extra checkpoint routes")
  let passed = 0
  for (const [i, result] of results.entries()) {
    checkRoute(suite, result, routes[i])
    if (result.status === "passed") passed++
    if (result.status === "infrastructure-error") {
      assert(infrastructure && i === results.length - 1, "expected stop at infrastructure error")
      // Only the register suites set scheduled before running the routes.
      if (suite !== "exchange") expected.scheduled = routes.length
      return finish()
    }
  }
  assert.equal(results.length, routes.length, "incomplete checkpoint schedule")
  expected.scheduled = routes.length
  expected.passed = passed
  expected.status = passed === routes.length ? "passed" : "failed"
  return finish()
}
