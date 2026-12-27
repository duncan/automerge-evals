import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { verify } from "../runner/evidence.js"
import { bundle } from "./readiness-inputs.js"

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
