import assert from "node:assert/strict"
import test from "node:test"
import { findingsSection } from "../runner/readiness-findings.js"

const passed = { status: "passed" }
const unsupported = { status: "unsupported", reason: "marks@1" }
const difference = { status: "expected-failure", step: 12, operation: { op: "check" },
  path: "edited/state/l/list/1/str", expected: { str: "b" }, actual: { counter: "1" },
  basis: "invariant", source: "original assertion" }

function row(id, transition, before, after, suite = "scenario", peer) {
  return { id, transition, suite, peer, from: before.status, to: after.status,
    before: { reproduce: `run baseline ${id}`, ...before }, after: { reproduce: `run candidate ${id}`, ...after } }
}

test("strict findings lead; newly executed failures and stale xfails are not ordinary gains or passes", () => {
  const results = [
    row("routine", "still-passing", passed, passed),
    row("gained-one", "coverage-gained", unsupported, passed),
    row("gained-two", "coverage-gained", unsupported, passed),
    row("fixed", "fix", difference, passed),
    row("newly-tested", "coverage-gained", unsupported, difference),
    row("stale", "still-passing", passed, { status: "unexpected-pass", reason: "unexpected pass: retry" }),
    row("lost", "coverage-lost", passed, unsupported),
    row("regressed", "regression", passed, difference),
    row("reclassified", "unrecognized-failure", difference, { ...difference, status: "failed" }),
    row("offline", "infrastructure-error", passed, { status: "infrastructure-error", error: "process exited" }),
  ]
  const text = findingsSection({ results }, null)
  assert.match(text, /^## Upgrade findings/)
  assert.doesNotMatch(text, /routine|gained-one|gained-two|attribution\/index/)
  const ordered = ["lost", "regressed", "reclassified", "process exited", "newly-tested", "unexpected pass: retry", "fixed", "1,2"]
  let position = -1
  for (const word of ordered) {
    assert(text.indexOf(word) > position, word)
    position = text.indexOf(word)
  }
  assert.match(text, /upgrade\/upgrade.json.*\/results\/7/)
  assert.match(text, /step .*12.*edited\/state\/l\/list\/1\/str.*expected .*\{"str":"b"\}.*got .*\{"counter":"1"\}.*invariant.*original assertion/)
  assert.match(text, /run candidate regressed/)
  assert.match(text, /run baseline fixed/)
  assert.match(text, /marks@1.*passed.*: 2 ·/)
})

test("joins verified reference evidence by case, suite, and fixed peer, not artifact order", () => {
  const results = [["reader", "rust"], ["writer", "rust"], ["reader", "javascript"]]
    .map(([suite, peer]) => row("shared", "regression", passed, difference, suite, peer))
  results.push(row("other", "regression", passed, difference, "reader", "rust"))
  const comparisons = ["signature-match", "different-signature", "non-assertion", "missing-row"]
  const rejection = { ...difference, step: 3, path: undefined, expected: "operation accepted", error: "requires numeric64@1" }
  const findings = results.map((r, i) => ({ ...r, evidence: [{
    build: { name: "rust", version: "0.13.0" }, comparison: comparisons[i],
    outcome: i === 3 ? undefined : "expected-failure",
    result: [difference, { ...difference, step: 15 }, rejection][i],
  }] })).reverse()
  const text = findingsSection({ results }, { index: { attribution: { findings } } })
  assert.match(text, /does not establish cause/)
  const [, ...items] = text.split("\n- **")
  assert.equal(items.length, 4)
  for (const [i, item] of items.entries()) {
    assert(item.includes(comparisons[i]))
    assert(item.includes(`/attribution/findings/${3 - i}/evidence`))
  }
  assert.match(items[0], /reader.*fixed peer.*rust/)
  assert.match(items[1], /writer.*fixed peer.*rust/)
  assert.match(items[1], /rust.*0.13.0.*expected-failure.*different-signature.*step .*15/)
  assert.match(items[2], /non-assertion.*rejected: .*requires numeric64@1/)
})

test("changed fixture assertions show both observations without inventing steps or trusting Markdown", () => {
  const attack = "</code>\n## fake [raw](bad)"
  const before = { ...difference, step: undefined, source: attack, actual: null }
  const after = { ...before, actual: "null", issue: attack, reproduce: attack }
  const results = [row(attack, "changed-failure", before, after, "fixture")]
  const text = findingsSection({ results }, null)
  assert.doesNotMatch(text, /step |\n## fake|\[raw\]\(bad\)/)
  assert.match(text, /Baseline: .*got <code>null<\/code>/)
  assert.match(text, /Candidate: .*got <code>"null"<\/code>/)
  assert.equal(text, findingsSection({ results }, null))
})
