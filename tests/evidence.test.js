import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { verify } from "../runner/evidence.js"
import { deriveBuilds } from "../runner/readiness-builds.js"
import { inputs } from "./readiness-inputs.js"

// Synthetic evidence assembled without Swift, Git or an executable adapter.
function bundle(t) {
  const dir = mkdtempSync(join(tmpdir(), "evidence-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = { ...inputs(), "package-lock.json": "{}" }
  const evalsRevision = "a".repeat(40), id = "a-case"
  const builds = deriveBuilds(files, evalsRevision)
  const identity = name => ({ name, version: builds[name].version, revision: builds[name].revision })
  const side = name => ({ id, status: "passed", reproduce: "example", adapters: [name], versions: [builds[name].version] })
  const row = { id, suite: "scenario", before: side("swift"), after: side("swift-fork"),
    from: "passed", to: "passed", transition: "still-passing" }
  const report = { format: 1, baseline: identity("swift"), candidate: identity("swift-fork"),
    peers: [identity("rust"), identity("javascript")], summary: { "still-passing": 1 }, exitCode: 0, results: [row] }
  const command = ["./automerge-eval", "upgrade", "--manifest", "generated/head/automerge-swift/Evals/.build/versions.json",
    "--baseline", "swift", "--candidate", "swift-fork", "--peer", "rust", "--peer", "javascript", "--id", id, "--json"]
  const index = { format: "swift-evidence/v1", evalsRevision, builds, upgrade: { id, command, exitCode: 0 },
    environment: { platform: "darwin", arch: "arm64", node: "22", swift: "6", rustc: "1", forkRustc: "1" },
    binaryDigests: Object.fromEntries([...Object.keys(builds), "wasm"].map(name => [name, "a".repeat(64)])) }
  const catalog = [{ id, fixture: false, interop: false }, { id: "other", fixture: true, interop: false }]
  function save() {
    files["catalog.json"] = JSON.stringify(catalog)
    files["upgrade.json"] = JSON.stringify(report)
    index.sha256 = {}
    for (const [file, text] of Object.entries(files)) {
      writeFileSync(join(dir, file), text)
      index.sha256[file] = createHash("sha256").update(text).digest("hex")
    }
    writeFileSync(join(dir, "index.json"), JSON.stringify(index))
  }
  save()
  return { dir, index, report, row, catalog, save }
}

test("offline verification preserves strict blocks and infrastructure errors", t => {
  const { dir, index, report, row, save } = bundle(t)
  assert.deepEqual(verify(dir, index.evalsRevision), { index, report })
  Object.assign(row.after, { status: "expected-failure", operation: { op: "check" }, step: 1, path: "after/state",
    expected: {}, actual: null, error: "difference at after/state", basis: "invariant", source: "example" })
  row.to = "expected-failure"
  row.transition = "regression"
  report.summary = { regression: 1 }
  index.upgrade.exitCode = report.exitCode = 1
  save()
  assert.equal(verify(dir).report.exitCode, 1)
  row.to = row.after.status = row.transition = "infrastructure-error"
  report.summary = { "infrastructure-error": 1 }
  index.upgrade.exitCode = report.exitCode = 2
  save()
  assert.equal(verify(dir).report.exitCode, 2)
})

test("offline verification rejects mixed revisions, missing files and changed bytes", t => {
  const { dir } = bundle(t)
  assert.throws(() => verify(dir, "f".repeat(40)), /wrong evals revision/)
  writeFileSync(join(dir, "upgrade.json"), "{}")
  assert.throws(() => verify(dir), /digest mismatch/)
  rmSync(join(dir, "fork.Cargo.lock"))
  assert.throws(() => verify(dir), /ENOENT/)
})

test("matching digests don't excuse inconsistent evidence", t => {
  for (const change of [
    ({ index }) => { index.format = "future" },
    ({ index }) => { index.upgrade.exitCode = 1 },
    ({ index }) => { index.builds.swift.core.version = "other" },
    ({ index }) => { index.upgrade.id = null; index.upgrade.command.splice(-3, 2) },
    ({ report }) => { report.format++ },
    ({ report }) => { report.peers[0].revision = "c".repeat(40) },
    ({ report }) => { report.exitCode = 1 },
    ({ report }) => { report.candidate.revision = "b".repeat(40) },
    ({ report }) => { report.results.push(report.results[0]) },
    ({ report }) => { report.summary = {} },
    ({ report }) => { report.policy = {} },
    ({ row }) => { row.after.versions[0] = "wrong" },
    ({ row }) => { row.transition = "fix" },
    ({ row }) => { row.suite = "fixture" },
  ]) {
    const example = bundle(t)
    change(example)
    example.save()
    assert.throws(() => verify(example.dir), String(change))
  }
})

test("an interop fixture needs both peer directions, self and a separate import", t => {
  const { dir, index, row, report, catalog, save } = bundle(t)
  const { builds } = index
  catalog[0] = { id: row.id, interop: true, fixture: true }
  function pair(suite, peer) {
    function side(name) {
      const adapters = suite === "reader" ? [peer, name] : [name, peer ?? name]
      return { ...row.before, adapters, versions: adapters.map(n => builds[n].version) }
    }
    return { ...row, suite, peer, before: side("swift"), after: side("swift-fork") }
  }
  const rows = [pair("self"), pair("writer", "rust"), pair("reader", "rust"),
    pair("writer", "javascript"), pair("reader", "javascript"), { ...row, suite: "fixture" }]
  function write(results) {
    report.results = results
    report.summary = { "still-passing": results.length }
    save()
  }
  write(rows)
  assert.equal(verify(dir).report.results.length, 6)
  for (const omitted of rows) {
    write(rows.filter(r => r !== omitted))
    assert.throws(() => verify(dir), /rows do not match selection/)
  }
})
