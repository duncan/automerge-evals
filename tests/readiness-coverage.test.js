import assert from "node:assert/strict"
import test from "node:test"
import { coveragePlan } from "../runner/swift-coverage.js"
import { coverageSection, coverageSummary } from "../runner/readiness-coverage.js"

function example(outcomes = {}) {
  const plan = coveragePlan([
    { id: "local", fixture: true, interop: false },
    { id: "exchange", fixture: false, interop: true },
  ])
  const reports = plan.map(({ run, ids }) => {
    const summary = {}
    const results = ids.map((id, i) => {
      const [status = "passed", reason] = outcomes[run.file]?.[i] ?? []
      summary[status] = (summary[status] ?? 0) + 1
      return { id, status, reason, adapters: run.adapters, versions: run.adapters.map(n => `${n}-version`),
        reproduce: `replay ${id}`, ...(run.profile && { seed: i + 42 }) }
    })
    return { results, summary }
  })
  return { index: { runs: plan.map(({ run }) => run) }, reports }
}

test("coverage keeps suites and directions separate; summary counts each result once", () => {
  const coverage = example({
    "run_swift.json": [["unsupported", "spans@1"]],
    "fixtures_swift.json": [["skipped", "not selected"]],
    "interop_javascript_swift.json": [["expected-failure", "known"]],
    "rich_swift_swift.json": [["unsupported", "conflicts@1"]],
    "disjoint-rich_swift_rust.json": [["failed"], ["infrastructure-error"]],
  })
  const before = structuredClone(coverage)
  const text = coverageSection(coverage)
  assert.equal(coverageSummary(coverage), "1 failed · 1 infrastructure error · 2 unsupported · 1 expected failure · 1 skipped")
  assert.match(text, /^## Coverage\n/)
  assert.ok(text.includes("swift <code>swift-version</code> | [1U](coverage/run_swift.json) | [1S](coverage/fixtures_swift.json) | 6P 1E | 69P 1U | 68P 1F 1I | 70P | 70P |"))
  assert.ok(text.includes("| javascript → swift | [1E](coverage/interop_javascript_swift.json)"))
  assert.ok(text.includes("| swift → javascript | [1P](coverage/interop_swift_javascript.json)"))
  for (const run of coverage.index.runs) assert.ok(text.includes(`(coverage/${run.file})`))
  for (const snippet of ["42–51", "rich v3", "--disjoint", "values v2", "pastvalues v1", "spans@1", "not selected",
    "replay exchange", "replay disjoint-rich-42", "replay disjoint-rich-43", "(coverage/disjoint-rich_swift_rust.json) /results/1 · infrastructure-error"])
    assert.ok(text.includes(snippet), snippet)
  assert.deepEqual(coverage, before)
})

test("capability attribution requires same-scope self evidence, not pair order", () => {
  const missing = ["unsupported", "conflicts@1"]
  const text = coverageSection(example({
    "rich_swift_swift.json": [missing, ["skipped"], ["infrastructure-error"]],
    "rich_rust_swift.json": [missing, missing, missing, missing],
    "interop_swift_rust.json": [missing],
    "rich_swift-fork_swift.json": [missing],
  }))
  const line = text.split("\n").find(l => l.includes("[rich · rust → swift]"))
  assert.match(line, /confirmed on swift: <code>conflicts@1<\/code> \(0\)/)
  assert.match(line, /participant unresolved: <code>conflicts@1<\/code> \(1, 2\)/)
  assert.match(line, /peer rust .* \(3\)/)
  assert.match(text, /interop_swift_rust.json\) — peer rust/)
  assert.match(text, /rich_swift-fork_swift.json\) — confirmed on swift:/)
})

test("untrusted diagnostics and reproductions stay data, including absent unsupported reasons", () => {
  const attack = "\n</details>|[run](javascript:bad)"
  const coverage = example({
    "run_swift.json": [["failed", attack]],
    "fixtures_swift.json": [["unsupported"]],
  })
  Object.assign(coverage.reports[0].results[0], { id: attack, reproduce: attack, error: { attack } })
  const text = coverageSection(coverage)
  assert.doesNotMatch(text, /<\/details>\||\[run\]\(javascript:/)
  assert.match(text, /reason not recorded/)
  assert.doesNotMatch(coverageSection(example()), /<details>/)
})
