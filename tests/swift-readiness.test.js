import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { evidenceContext } from "../runner/evidence.js"
import { derive } from "../runner/swift-native.js"
import { readiness } from "../runner/swift-readiness.js"
import { bundle, probe } from "./readiness-inputs.js"

function review(t) {
  const parent = bundle(t)
  const dir = mkdtempSync(join(tmpdir(), "readiness-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const upgrade = join(dir, "upgrade")
  function save() {
    parent.save()
    cpSync(parent.dir, upgrade, { recursive: true })
  }
  save()
  return { ...parent, dir, upgrade, save }
}

function addNative({ dir, upgrade }, exitCode = 0) {
  const path = join(dir, "native")
  mkdirSync(path)
  const raw = { "swift-api.json": Buffer.from(JSON.stringify(probe())), "stderr.txt": Buffer.alloc(0),
    "process.json": Buffer.from(JSON.stringify({ exitCode, signal: null }, null, 2) + "\n") }
  for (const [file, bytes] of Object.entries(raw)) writeFileSync(join(path, file), bytes)
  const reports = derive(evidenceContext(upgrade), raw)
  for (const [name, report] of Object.entries(reports))
    writeFileSync(join(path, name + ".json"), JSON.stringify(report, null, 2) + "\n")
}

test("linked CLI reads a partial selection without adapters, preserves raw bytes and reports native gaps", t => {
  const data = review(t)
  addNative(data)
  const { dir, index } = data
  symlinkSync(resolve("runner"), join(dir, "scripts"), "dir")
  const contents = () => ["upgrade", "native"].flatMap(folder =>
    readdirSync(join(dir, folder)).map(file => readFileSync(join(dir, folder, file))))
  const before = contents()
  const run = rev => spawnSync(process.execPath, ["scripts/swift-readiness.js", ".", "--evals-revision", rev],
    { cwd: dir, env: { ...process.env, PATH: "" }, encoding: "utf8" })
  const { status, stderr, stdout } = run(index.evalsRevision)
  assert.equal(status, 0, stderr)
  assert.equal(stdout, readiness(dir).markdown)
  for (const text of ["Strict upgrade: PASSED", "Filtered", "a-case", "Not supplied", "Fork unavailable",
    "1 passed, 1 failed, 5 observation-only", "-905182979877 → -905182979876 ms", "vary between runs",
    "native/swift-api.json", "historical-conflict", index.builds.swift.revision, index.binaryDigests.rust])
    assert(stdout.includes(text), text)
  assert.match(stdout, /Checkpoints .*Missing — not supplied/)
  assert.doesNotMatch(stdout, /## Checkpoints|checkpoints\//)
  assert.equal(stdout.match(/Missing — not supplied/g).length, 4)
  assert.deepEqual(contents(), before)
  assert.equal(run("b".repeat(40)).status, 2)
  writeFileSync(join(dir, "upgrade", "upgrade.json"), "{}")
  const invalid = run(index.evalsRevision)
  assert.equal(invalid.status, 2)
  assert.equal(invalid.stdout, "")
  assert.match(invalid.stderr, /digest mismatch/)
})

test("inconsistent companions are excluded; a verified probe error stays visible", t => {
  const data = review(t)
  addNative(data, 3)
  const { dir } = data
  for (const name of ["coverage", "migration", "attribution", "checkpoints"]) mkdirSync(join(dir, name))
  const result = readiness(dir)
  assert.equal(result.exitCode, 2)
  assert.equal(result.markdown.match(/Invalid — excluded/g).length, 4)
  assert.match(result.markdown, /Checkpoints .*Invalid — excluded/)
  assert.match(result.markdown, /probe error; checks not run/)
  assert.doesNotMatch(result.markdown, /## Coverage|## Checkpoints|\]\(checkpoints\/|## Offline ballot migration|rawDate/)
  // Valid data from a different run still cannot be joined.
  data.index.environment.arch = "other"
  data.save()
  const invalid = readiness(dir)
  assert.equal(invalid.markdown.match(/Invalid — excluded/g).length, 5)
  assert.doesNotMatch(invalid.markdown, /probe error|## Direct Swift API/)
})

test("policy cannot conceal a strict block; stale and resolved entries and untrusted text are visible", t => {
  const { dir, row, report, index, save } = review(t)
  const signature = { status: "failed", step: 12, operation: { op: "check" }, path: "k", expected: 2, actual: 1 }
  const policy = join(dir, "policy.json")
  const entry = { id: row.id, suite: row.suite, signature, issue: "https://example.org/1", reason: "review | </code>\n# forged" }
  const write = () => writeFileSync(policy, JSON.stringify({ format: 1, baseline: report.baseline, candidate: report.candidate, accept: [entry] }))
  write()
  assert.match(readiness(dir, { policy }).markdown, /resolved: 1/)
  Object.assign(row.after, signature, { error: "difference at k", basis: "invariant", source: "source" })
  Object.assign(row, { transition: "regression", to: "failed" })
  report.summary = { regression: 1 }
  index.upgrade.exitCode = report.exitCode = 1
  save()
  assert.match(readiness(dir).markdown, /Not supplied/)
  const { markdown, exitCode } = readiness(dir, { policy })
  assert.equal(exitCode, 0)
  assert.match(markdown, /Strict upgrade: BLOCKED/)
  assert.match(markdown, /Release policy: allowed/)
  assert.match(markdown, /accepted: 1/)
  assert.match(markdown, /https:\/\/example.org\/1/)
  assert.doesNotMatch(markdown, /review \||\n# forged/)
  entry.signature.actual = 0
  write()
  assert.match(readiness(dir, { policy }).markdown, /stale: 1[\s\S]*signature mismatch/)
  writeFileSync(policy, "{}")
  assert.throws(() => readiness(dir, { policy }), /invalid accepted regressions/)
})

test("nothing executed differs from infrastructure failure and neither means pass", t => {
  for (const [status, transition, label] of [["unsupported", "not-run", "NOT RUN"],
    ["infrastructure-error", "infrastructure-error", "INFRASTRUCTURE ERROR"]]) {
    const { dir, row, report, index, save } = review(t)
    row.before.status = row.after.status = row.from = row.to = status
    row.transition = transition
    report.summary = { [transition]: 1 }
    report.exitCode = index.upgrade.exitCode = 2
    save()
    const result = readiness(dir)
    assert.equal(result.exitCode, 0)
    assert(result.markdown.includes(`Strict upgrade: ${label} (exit 2)`))
  }
})

test("same transition counts can conceal a newly blocking outcome under a different xfail classification", t => {
  const { dir, row, report, index, save } = review(t)
  row.from = row.before.status = "unsupported"
  row.transition = "coverage-gained"
  report.summary = { "coverage-gained": 1 }
  Object.assign(row.after, { step: 5, operation: { op: "check" }, path: "k", expected: 2, actual: 1,
    error: "difference at k", basis: "invariant", source: "example" })
  for (const [status, exit, verdict] of [["expected-failure", 0, "PASSED"], ["failed", 1, "BLOCKED"]]) {
    row.to = row.after.status = status
    report.exitCode = index.upgrade.exitCode = exit
    save()
    const { markdown } = readiness(dir)
    assert(markdown.includes(`Strict upgrade: ${verdict}`))
    assert(markdown.includes(`Candidate outcomes: <code>${status}</code> 1`))
    assert.match(markdown, /Newly exercised comparisons: 0 passed out of 1/)
    assert.match(markdown, /expected <code>2<\/code>, got <code>1/)
  }
})
