import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { generate } from "../generators/random.js"
import { coveragePlan, verify } from "../runner/swift-coverage.js"
import { bundle } from "./readiness-inputs.js"

const digest = bytes => createHash("sha256").update(bytes).digest("hex")
function example(t) {
  const parent = bundle(t)
  parent.catalog.push({ id: "exchange", fixture: false, interop: true })
  parent.save()
  const dir = mkdtempSync(join(tmpdir(), "coverage-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const index = { format: "swift-coverage/v1", evalsRevision: parent.index.evalsRevision,
    indexSha256: digest(readFileSync(join(parent.dir, "index.json"))), runs: [] }
  const reports = []
  for (const { run, ids } of coveragePlan(parent.catalog, true)) {
    const { adapters } = run
    const versions = adapters.map(n => parent.index.builds[n].version)
    const summary = {}
    const results = ids.map((id, i) => {
      const status = run.scope === "fixtures" ? "infrastructure-error"
        : ["unsupported", "expected-failure", "failed", "infrastructure-error", "skipped"][i] ?? "passed"
      summary[status] = (summary[status] ?? 0) + 1
      return { id, adapters, versions, status, reproduce: "example", ...(run.profile && { seed: 42 + i }) }
    })
    const text = JSON.stringify({ format: 1, results, summary })
    reports.push(JSON.parse(text))
    writeFileSync(join(dir, run.file), text)
    index.runs.push({ ...run, sha256: digest(text), exitCode: summary.failed || summary["infrastructure-error"] ? 1 : 0 })
  }
  writeFileSync(join(dir, "index.json"), JSON.stringify(index))
  return { dir, index, reports, check: () => verify(parent.dir, dir) }
}

test("full catalog even after filtered upgrade, separate imports, unique ordered pairs and real schedule versions", t => {
  const { index, reports, check } = example(t)
  assert.deepEqual(check(), { index, reports })
  assert.equal(index.runs.length, 64)
  for (const scope of ["run", "fixtures"]) {
    const runs = index.runs.filter(r => r.scope === scope)
    assert.deepEqual(runs.map(r => r.adapters), [["swift"], ["swift-fork"]])
    assert(runs.every(r => r.command.includes("--adapter")))
  }
  assert.deepEqual(reports[0].results.map(r => r.id), ["a-case", "other"])
  assert.deepEqual(reports[1].results.map(r => r.id), ["other"])
  const pairs = new Set()
  for (const name of ["swift", "swift-fork"]) for (const peer of ["rust", "javascript", "swift", "swift-fork"]) {
    pairs.add(`${name},${peer}`)
    pairs.add(`${peer},${name}`)
  }
  for (const scope of ["interop", "rich", "disjoint-rich", "values", "pastvalues"]) {
    const runs = index.runs.filter(r => r.scope === scope)
    assert.deepEqual(runs.map(r => r.command[r.command.indexOf("--pair") + 1]).sort(), [...pairs].sort())
    if (scope === "interop") continue
    const run = runs[0]
    for (const row of reports[index.runs.indexOf(run)].results) {
      const scenario = generate(row.seed, run)
      assert.equal(scenario.id, row.id)
      assert.equal(scenario.source, run.source)
    }
  }
})

test("offline checks reject mixed evidence, missing runs and inconsistent reports even after rehashing", t => {
  const { dir, index, reports, check } = example(t)
  const i = index.runs.findIndex(r => r.scope === "values" && r.adapters.join() === "rust,swift-fork")
  for (const change of [
    ({ index }) => { index.indexSha256 = "f".repeat(64) },
    ({ index }) => { index.evalsRevision = "b".repeat(40) },
    ({ index }) => { index.runs.pop() },
    ({ index }) => { index.runs[1] = index.runs[0] },
    ({ run }) => { run.command[0] = "other" },
    ({ run }) => { run.source = "v0" },
    ({ run }) => { run.exitCode = 0 },
    ({ run }) => { run.sha256 = "0".repeat(64) },
    ({ report }) => { report.results.pop() },
    ({ report }) => { report.results[1].id = report.results[0].id },
    ({ report }) => { report.summary.failed++ },
    ({ row }) => { row.status = "unknown" },
    ({ row }) => { row.seed++ },
    ({ row }) => { row.adapters.reverse() },
    ({ row }) => { row.versions[0] = "wrong" },
  ]) {
    const copy = structuredClone(index), report = structuredClone(reports[i]), run = copy.runs[i]
    change({ index: copy, run, report, row: report.results[0] })
    const text = JSON.stringify(report)
    if (run.sha256 === index.runs[i].sha256) run.sha256 = digest(text)
    writeFileSync(join(dir, run.file), text)
    writeFileSync(join(dir, "index.json"), JSON.stringify(copy))
    assert.throws(check, String(change))
  }
})
