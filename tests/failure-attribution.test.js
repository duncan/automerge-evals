import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { attribution } from "../runner/failure-attribution.js"
import { evaluate } from "../runner/evaluate.js"
import { evaluateFixture, readFixture } from "../runner/fixtures.js"
import { read, root, validateScenario } from "../runner/schema.js"

// Synthetic upgrade artifacts, using real build identities solely to exercise the pin check.
const manifest = read(root + "versions.json")
function build(name) {
  const { version, revision } = manifest.adapters[name] ?? manifest.builds[name]
  return { name, version, revision }
}
const assertion = {
  status: "failed", step: 2, operation: { op: "check", doc: "a" }, path: "after/state/n",
  expected: { str: "é" }, actual: { str: "e\u0301" }, error: "difference at after/state/n",
  basis: "invariant", source: "synthetic", issue: "https://example.org/1",
}
function synthetic(name, failure = assertion, suite = "scenario", peer) {
  const candidate = build(name), baseline = build("swift")
  const id = failure.id ?? "synthetic"
  const side = (b, outcome) => {
    const pair = suite === "writer" ? [b, peer] : suite === "reader" ? [peer, b] : [b]
    return { id, adapters: pair.map(x => x.name), versions: pair.map(x => x.version), reproduce: "synthetic", ...outcome }
  }
  const to = failure.status
  const transition = ({ passed: "still-passing", unsupported: "coverage-lost", skipped: "coverage-lost",
    "infrastructure-error": "infrastructure-error" })[to] ?? "regression"
  if (suite === "fixture") failure = { ...failure, step: undefined }
  const row = { id, suite, peer: peer?.name, from: "passed", to, transition,
    before: side(baseline, { status: "passed" }), after: side(candidate, failure) }
  return { format: 1, baseline, candidate, peers: peer ? [peer] : [], results: [row] }
}
const target = synthetic("javascript")
const reference = synthetic("rust")
const comparison = (ref, input = target) => attribution(input, [ref]).findings[0].evidence[0].comparison

test("same structured observation, not an attribution or a verdict", () => {
  const ref = synthetic("rust", { ...assertion, status: "expected-failure", issue: "https://example.org/2", reason: "different" })
  const report = attribution({ ...target, policy: {} }, [ref])
  const [finding] = report.findings
  assert.equal(finding.cause, "unresolved")
  assert.equal(finding.transition, "regression")
  assert.equal(finding.evidence[0].comparison, "signature-match")
  assert.equal(finding.evidence[0].result.issue, "https://example.org/2")
  assert.equal(finding.after.issue, assertion.issue)
  assert.equal(comparison(target), "same-revision")
  for (const change of [{ step: 3 }, { operation: { op: "merge" } }, { actual: { str: "x" } },
    { expected: null }, { path: "x", error: "difference at x" }, { basis: "reference" }, { source: "other" }])
    assert.equal(comparison(synthetic("rust", { ...assertion, ...change })), "different-signature")
})

test("no matches across suites, directions, or changed fixed peer revisions", () => {
  const peer = build("javascript-3.5.0")
  const writer = synthetic("javascript", assertion, "writer", peer)
  assert.equal(comparison(synthetic("rust", assertion, "fixture")), "missing-row")
  assert.equal(comparison(synthetic("rust", assertion, "reader", peer), writer), "missing-row")
  assert.equal(comparison(synthetic("rust", assertion, "writer", peer), writer), "signature-match")
  assert.equal(comparison(synthetic("rust", assertion, "writer", { ...peer, revision: "other" }), writer), "different-peer")
})

test("coverage gaps, infrastructure, passes and identical adapter rejections are not assertion matches", () => {
  for (const status of ["skipped", "unsupported", "passed", "infrastructure-error"]) {
    const ref = synthetic("rust", { status })
    assert.equal(comparison(ref), "no-reference-failure")
    assert.deepEqual(attribution(ref, [target]).findings, [])
  }
  const rejection = { ...assertion, expected: "operation accepted", error: "adapter limitation", actual: "adapter limitation" }
  delete rejection.path
  assert.equal(comparison(synthetic("rust", rejection), synthetic("javascript", rejection)), "non-assertion")
})

test("reject malformed or ambiguous artifacts instead of joining by ID alone", () => {
  assert.throws(() => attribution(target, [reference, reference]), /duplicate reference/)
  assert.throws(() => comparison({ ...reference, results: [...reference.results, ...reference.results] }), /duplicate comparison/)
  assert.throws(() => comparison({ ...reference, format: 2 }), /format 1/)
  assert.throws(() => comparison({ ...reference, candidate: { ...reference.candidate, revision: "other" } }), /not a pinned/)
  for (const mutate of [r => delete r.after.actual, r => delete r.after.path, r => delete r.after.expected,
    r => r.after.id = "another", r => r.after.versions = ["wrong"], r => r.after.status = "unsupported",
    r => r.after.adapters = ["other"], r => r.to = "passed", r => r.transition = "fix"]) {
    const broken = structuredClone(reference)
    mutate(broken.results[0])
    assert.throws(() => comparison(broken))
  }
})

test("real pinned JS upgrades: same symptom across releases is not independent confirmation", () => {
  function upgrade(baseline, candidate) {
    const child = spawnSync(process.execPath, [root + "automerge-eval", "upgrade", "--baseline", baseline,
      "--candidate", candidate, "--id", "list-increment-conflict", "--json"], { encoding: "utf8" })
    assert.equal(child.status, 0, child.stderr)
    return JSON.parse(child.stdout)
  }
  const previous = "javascript-3.5.0", current = "javascript"
  const [finding] = attribution(upgrade(previous, current), [upgrade(current, previous)]).findings
  assert.equal(finding.evidence[0].comparison, "signature-match")
  assert.equal(finding.evidence[0].repeatsBaselineRevision, true)
  assert.equal(finding.after.path, "reloaded/state/l/list/1/str")
  assert.match(finding.evidence[0].result.issue, /issues\/1847$/)
  assert.equal(finding.cause, "unresolved")
})

test("a post-import hash rewrite keeps its missing dependencies in upgrade JSON", async () => {
  const scenario = validateScenario(read(root + "scenarios/binary-ladder/atomic-03-int.json"))
  const { observation } = readFixture(scenario.id)
  const [original] = observation.heads
  const rewritten = "1".repeat(64), head = "2".repeat(64)
  // Synthetic reader: same contents and a valid two-change history, but a new root hash.
  const edited = {
    ...observation, state: { ...observation.state, __post_import: { bool: true } },
    graph: { [rewritten]: [], [head]: [rewritten] }, heads: [head],
    actors: { [rewritten]: observation.actors[original], [head]: "eeee" },
  }
  async function report(name) {
    let changed = false
    const reader = {
      version: build(name).version,
      hello: () => ({ capabilities: scenario.requires }),
      send({ op }) {
        if (op === "edit") changed = true
        if (op === "inspect") return changed ? edited : observation
        return null
      },
    }
    const result = await evaluate(scenario, [name], new Map([[name, reader]]), evaluateFixture)
    assert.equal(result.status, "failed")
    assert.equal(result.path, "document/post-edit/graph/" + original)
    return JSON.parse(JSON.stringify(synthetic(name, result, "fixture")))
  }
  const input = await report("javascript"), ref = await report("rust")
  assert.deepEqual(input.results[0].after.expected, [])
  assert.equal(input.results[0].after.actual, null)
  assert.equal(comparison(ref, input), "signature-match")
  delete ref.results[0].after.actual
  assert.throws(() => comparison(ref, input), /invalid failure evidence/)
})
