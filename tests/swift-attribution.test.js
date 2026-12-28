import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { attribution } from "../runner/failure-attribution.js"
import { verify } from "../runner/swift-attribution.js"
import { bundle } from "./readiness-inputs.js"

const digest = data => createHash("sha256").update(data).digest("hex")
const failure = { status: "failed", step: 12, operation: { op: "check" }, path: "after/state",
  expected: {}, actual: null, error: "difference at after/state", basis: "invariant", source: "example" }

function example(t, full = false) {
  const { dir: source, index: parent, report, row, catalog, save } = bundle(t)
  const dir = mkdtempSync(join(tmpdir(), "attribution-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  if (full) {
    parent.upgrade.id = null
    parent.upgrade.command.splice(-3, 2)
    catalog[0].interop = true
    function pair(suite, peer) {
      function side(name) {
        const adapters = suite === "reader" ? [peer, name] : [name, peer ?? name]
        return { ...row.before, adapters, versions: adapters.map(n => parent.builds[n].version) }
      }
      return { ...row, suite, peer, before: side("swift"), after: side("swift-fork") }
    }
    report.results = [pair("self"), ...report.peers.flatMap(p => [pair("writer", p.name), pair("reader", p.name)]),
      ...["scenario", "fixture"].map(suite => ({ ...row, suite, id: "other",
        before: { ...row.before, id: "other" }, after: { ...row.after, id: "other" } }))]
  }
  const selected = full ? 1 : 0
  const target = report.results[selected]
  Object.assign(target.after, failure)
  Object.assign(target, { to: "failed", transition: "regression" })
  report.summary = full ? { regression: 1, "still-passing": 6 } : { regression: 1 }
  parent.upgrade.exitCode = report.exitCode = 1
  // Simulate an archive from a checkout with a different Rust pin.
  const revision = "f".repeat(40)
  parent.builds.rust.revision = report.peers[0].revision = revision
  save()
  for (const file of ["versions.json", "fork-manifest.json"]) {
    const path = join(source, file)
    const data = JSON.parse(readFileSync(path))
    data.adapters.rust.revision = revision
    writeFileSync(path, JSON.stringify(data))
    parent.sha256[file] = digest(readFileSync(path))
  }
  writeFileSync(join(source, "index.json"), JSON.stringify(parent))
  const reports = report.peers.map(peer => {
    const ref = structuredClone(report)
    ref.candidate = { ...peer }
    for (const { after } of ref.results) {
      after.adapters = after.adapters.map(n => n === "swift-fork" ? peer.name : n)
      after.versions = after.adapters.map(n => parent.builds[n].version)
    }
    if (peer.name === "javascript") ref.results[selected].after.step = 15
    return ref
  })
  const runs = reports.map(({ candidate: { name }, exitCode }) => ({ candidate: name, file: `${name}.json`,
    command: parent.upgrade.command.map(arg => arg === "swift-fork" ? name : arg), exitCode }))
  const index = { format: "swift-attribution/v1", indexSha256: digest(readFileSync(join(source, "index.json"))),
    evalsRevision: parent.evalsRevision, id: parent.upgrade.id, runs,
    attribution: attribution(report, reports, new Map(Object.entries(parent.builds))) }
  function write() {
    for (const [i, ref] of reports.entries()) {
      const bytes = JSON.stringify(ref) + "\n"
      writeFileSync(join(dir, `${ref.candidate.name}.json`), bytes)
      runs[i].sha256 = digest(bytes)
    }
    writeFileSync(join(dir, "index.json"), JSON.stringify(index))
  }
  write()
  return { source, dir, index, reports, report, write, check: () => verify(source, dir) }
}

test("archived pins, exact selection, peer direction and differing assertion signatures", t => {
  for (const full of [false, true]) {
    const { check, reports } = example(t, full)
    assert.throws(() => attribution(reports[1], [reports[0]]), /not a pinned reference/)
    const { index } = check()
    assert.equal(index.id, full ? null : "a-case")
    assert.deepEqual(index.runs.map(r => r.exitCode), [1, 1])
    const [finding] = index.attribution.findings
    assert.equal(finding.cause, "unresolved")
    assert.equal(finding.suite, full ? "writer" : "scenario")
    assert.equal(finding.peerBuild?.name, full ? "rust" : undefined)
    assert.deepEqual(finding.evidence.map(e => [e.build.name, e.comparison, e.result.step]),
      [["rust", "signature-match", 12], ["javascript", "different-signature", 15]])
  }
})

test("valid infrastructure errors and passes are not assertion matches", t => {
  const { index, reports, report, write, check } = example(t)
  for (const [i, ref] of reports.entries()) {
    const status = i ? "passed" : "infrastructure-error"
    const [row] = ref.results
    row.after = { ...row.before, status, adapters: [ref.candidate.name], versions: [ref.candidate.version] }
    row.to = status
    row.transition = i ? "still-passing" : status
    ref.summary = { [row.transition]: 1 }
    index.runs[i].exitCode = ref.exitCode = i ? 0 : 2
  }
  index.attribution = attribution(report, reports, new Map(report.peers.map(b => [b.name, b])))
  write()
  const [finding] = check().index.attribution.findings
  assert.deepEqual(finding.evidence.map(e => e.outcome), ["infrastructure-error", "passed"])
  assert(finding.evidence.every(e => e.comparison === "no-reference-failure"))
})

test("rehashing cannot excuse wrong identities, scope, process exits, verdicts or findings", t => {
  for (const change of [
    i => i.format = "future", i => i.evalsRevision = "wrong", i => i.id = "a-case",
    i => i.runs[1].command.splice(-1, 0, "--id", "a-case"), i => i.runs[0].file = "../rust.json",
    i => i.runs[0].exitCode = 0, i => i.runs.reverse(),
    i => i.attribution.findings[0].evidence[1].comparison = "signature-match",
    (_, r) => r.baseline.revision = "other", (_, r) => r.candidate.version = "other",
    (_, r) => r.peers[1].revision = "other", (_, r) => r.peers.shift(),
    (_, r) => r.policy = {}, (_, r) => r.exitCode = 0, (_, r) => r.summary = {},
    (_, r) => { r.results.pop(); r.summary["still-passing"]-- },
    (_, r) => r.results[2] = r.results[1], (_, r) => r.results[3].after.adapters.reverse(),
    (_, r) => r.results[1].after.step++, (_, r) => delete r.results[1].after.actual,
  ]) {
    const { index, reports, write, check } = example(t, true)
    change(index, reports[0])
    write()
    assert.throws(check, String(change))
  }
})

test("bind exact parent and reference bytes; reject symlinked reports", t => {
  for (const parent of [true, false]) {
    const { source, dir, check } = example(t)
    appendFileSync(parent ? join(source, "index.json") : join(dir, "javascript.json"), "\n")
    assert.throws(check, /inconsistent attribution/)
  }
  const { dir, check } = example(t)
  const path = join(dir, "rust.json")
  renameSync(path, path + ".original")
  symlinkSync(path + ".original", path)
  assert.throws(check, /not a regular file/)
})
