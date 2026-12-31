import assert from "node:assert/strict"
import test from "node:test"
import { checkpointMatrix, checkpointSection, checkpointSummary } from "../runner/readiness-checkpoints.js"

function sample() {
  const runs = [], reports = []
  for (const adapter of ["swift", "swift-fork", "rust", "rust-0.12.0"]) {
    for (const suite of ["exchange", "registers", "register-documents"]) {
      const version = adapter === "swift" ? "0.7.2" : `${adapter}-version`
      runs.push({ adapter, version, suite, file: `${suite}_${adapter}.json` })
      const gap = adapter === "swift" && suite !== "exchange"
      reports.push({ seed: 42, ...(gap ? { status: "unsupported", results: [] } :
        { status: "passed", scheduled: 1, results: [{ status: "passed" }] }) })
    }
  }
  return { index: { runs, exitCode: 0 }, reports }
}

test("checkpoint gate counts runs, not routes or allowed capability gaps as passes", () => {
  const data = sample()
  assert.equal(checkpointSummary(data), "**NO REGRESSIONS (exit 0)** · seed 42 · 12 runs: 10 passed · 0 failed · 0 infrastructure errors · 2 unsupported")
  const text = checkpointSection(data)
  assert.match(text, /seed 42.*checkpoints\/index.json.*separate from the strict upgrade/)
  assert.match(text, /swift <code>0.7.2<\/code> .*registers_swift.json\) \| unsupported \| —/)
  assert.match(text, /register-documents_swift-fork.json\) \| passed \| 1 \/ 1/)
  for (const run of data.index.runs) assert.ok(text.includes(`(checkpoints/${run.file})`))
  assert.doesNotMatch(text, /<details>/)
})

test("checkpoint failures identify the archived stage and preserve partial results safely", () => {
  const data = sample()
  data.index.exitCode = 1
  const attack = "</code>\n|[click](bad)"
  data.reports[4] = { status: "failed", scheduled: 2, results: [{ status: "passed" },
    { status: "failed", id: "conflict", stage: "candidate:apply", error: attack }] }
  assert.match(checkpointSummary(data), /BLOCKED \(exit 1\).*9 passed · 1 failed/)
  data.index.exitCode = 2
  data.reports[6] = { status: "infrastructure-error", error: `reference unavailable ${attack}`, results: [] }
  data.reports[9] = { status: "infrastructure-error", results: [{ status: "passed" },
    { status: "infrastructure-error", id: attack, stage: attack, error: "timeout" }] }
  assert.match(checkpointSummary(data), /BLOCKED \(exit 2\).*7 passed · 1 failed · 2 infrastructure errors/)
  const text = checkpointSection(data)
  assert.match(text, /registers_swift-fork.json\) \| failed \| 1 \/ 2/)
  assert.match(text, /registers_swift-fork.json\) \/results\/1 .*conflict.*stage <code>candidate:apply/)
  assert.match(text, /exchange_rust.json\).*reference unavailable/)
  assert.match(text, /exchange_rust-0.12.0.json\) \| infrastructure-error \| 1 \/ unknown/)
  assert.match(text, /timeout/)
  assert.doesNotMatch(text, /\[click\]|undefined/)
})

test("the hosted summary distinguishes passed routes from a failed run", () => {
  const reports = [{ adapter: "swift", version: "0.7.2", status: "failed", passed: 24, scheduled: 32 },
    { adapter: "swift", status: "unsupported" }, { adapter: "swift", status: "unsupported" }]
  assert.match(checkpointMatrix({ reports }), /24\/32 passed; 8 failed \| unsupported \| unsupported/)
})
