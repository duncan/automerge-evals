import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { verify } from "../runner/swift-migration.js"
import { root } from "../runner/schema.js"
import { bundle, version } from "./readiness-inputs.js"

const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const rust = "adapters/rust/versions/0.12.0"
const path = "migrations/offline-votes.json", ballot = readFileSync(join(root, path))
const { steps, source, basis } = JSON.parse(ballot)
const adapters = ["swift", "rust-0.12.0", "swift-fork"]
const args = ["--manifest", "generated/head/automerge-swift/Evals/.build/versions.json", ...adapters]

function example(t) {
  const parent = bundle(t), dir = mkdtempSync(join(tmpdir(), "migration-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lock = readFileSync(join(root, rust, "Cargo.lock"))
  const write = (name, bytes) => writeFileSync(join(dir, name), bytes)
  write("rust-0.12.0.Cargo.lock", lock)
  write("offline-votes.json", ballot)
  const index = { format: "swift-migration/v1", indexSha256: digest(readFileSync(join(parent.dir, "index.json"))),
    evalsRevision: parent.index.evalsRevision, scenario: { path, source, sha256: digest(ballot) },
    relay: { name: adapters[1], version: "0.12.0", revision: "1755d0dbd9a467cb849cf08a5c86e207835f5533",
      adapterRevision: parent.index.evalsRevision, executable: rust + "/target/debug/automerge-eval-rust",
      buildCommand: ["cargo", "build", "--locked", "--manifest-path", rust + "/Cargo.toml", "--target-dir", rust + "/target",
        "--message-format=json-render-diagnostics"], lockSha256: digest(lock), binarySha256: "b".repeat(64) },
    command: ["node", "runner/migration.js", ...args], exitCode: 1 }
  function check(outcome, change = () => {}) {
    const row = { id: "offline-votes", adapters: [...adapters], versions: ["0.7.2", "0.12.0", version],
      reproduce: "npm run migration -- " + args.join(" "), observations: {}, ...outcome }
    const report = { format: 1, results: [row], summary: { [row.status]: 1 } }
    const copy = structuredClone(index)
    change({ index: copy, report, row })
    const raw = JSON.stringify(report)
    write("migration.json", raw)
    copy.sha256 ??= digest(raw)
    write("index.json", JSON.stringify(copy))
    assert.deepEqual(verify(parent.dir, dir), { index: copy, report })
  }
  return { check, parent, index, dir, write }
}

const unsupported = { status: "unsupported", reason: "binary@1, changes@1" }
test("one exact route, unsupported is exit 1; reject inconsistent evidence even after rehashing", t => {
  const { check } = example(t)
  check(unsupported)
  for (const change of [
    ({ index }) => { index.exitCode = 0 },
    ({ index }) => { index.command.pop() },
    ({ index }) => { index.indexSha256 = "f".repeat(64) },
    ({ index }) => { index.relay.binarySha256 = "missing" },
    ({ index }) => { index.relay.buildCommand.splice(2, 1) },
    ({ index }) => { index.sha256 = "e".repeat(64) },
    ({ report }) => { report.results.push(report.results[0]) },
    ({ report }) => { report.summary.failed = 1 },
    ({ row }) => { row.reproduce = "other" },
    ({ row }) => { row.id = "another" },
    ({ row }) => { row.adapters.reverse() },
    ({ row }) => { row.versions[1] = "0.13.0" },
    ({ row }) => { row.reason = "not run" },
    ({ row }) => { row.error = "failed" },
  ]) assert.throws(() => check(unsupported, change), String(change))
})

test("relay identity is pinned even when both manifests agree", t => {
  const { check, parent, index } = example(t)
  for (const file of ["versions.json", "fork-manifest.json"]) {
    const path = join(parent.dir, file), manifest = JSON.parse(readFileSync(path))
    manifest.builds[adapters[1]].command = ["elsewhere"]
    writeFileSync(path, JSON.stringify(manifest))
    parent.index.sha256[file] = digest(readFileSync(path))
  }
  const path = join(parent.dir, "index.json")
  writeFileSync(path, JSON.stringify(parent.index))
  index.indexSha256 = digest(readFileSync(path))
  assert.throws(() => check(unsupported), /wrong relay/)
})

test("pinned scenario, lock and regular files only", t => {
  const { check, index, write, dir } = example(t)
  write("offline-votes.json", "{}")
  index.scenario.sha256 = digest("{}")
  assert.throws(() => check(unsupported), /wrong ballot/)
  write("offline-votes.json", ballot)
  index.scenario.sha256 = digest(ballot)
  write("rust-0.12.0.Cargo.lock", "other")
  index.relay.lockSha256 = digest("other")
  assert.throws(() => check(unsupported), /wrong relay lock/)
  const file = join(dir, "rust-0.12.0.Cargo.lock")
  rmSync(file)
  symlinkSync(join(root, rust, "Cargo.lock"), file)
  assert.throws(() => check(unsupported), /not a regular file/)
})

test("distinguish error, rejection and checkpoint difference", t => {
  const { check } = example(t)
  check({ status: "infrastructure-error", error: "adapter exited 1", crash: "exit 1 during hello" })
  const failed = { status: "failed", basis, source }
  const rejection = { ...failed, step: 2, operation: steps[1], error: "refused", expected: "operation accepted", actual: "refused" }
  check(rejection)
  assert.throws(() => check({ ...rejection, step: 1 }))
  assert.throws(() => check({ ...rejection, actual: "other" }))
  const base = { state: {}, objects: {}, heads: [], graph: {}, actors: {} }
  const path = "base/state/votes"
  const difference = { ...failed, step: 3, operation: steps[2], observations: { base }, path, error: "difference at " + path,
    expected: { votes: { counter: "0" } }, actual: {} }
  check(difference)
  assert.throws(() => check({ ...difference, path: "elsewhere" }))
  assert.throws(() => check({ ...difference, observations: {} }))
})

test("a pass requires convergence and exact ballot histories", t => {
  const { check, index } = example(t)
  index.exitCode = 0
  const observations = {}
  const hashes = ["a", "b", "c", "d", "e"].map(c => c.repeat(64))
  const actors = ["aa", "bb", "cc", "dd", "bb"], deps = [[], [0], [0], [2], [1, 3]]
  const histories = { base: [0], local: [0, 1], revised: [0, 2], counted: [0, 2, 3], merged: [0, 1, 2, 3], closed: [0, 1, 2, 3, 4] }
  for (const { op, as, same, expect } of steps) if (op === "check") {
    if (same) observations[as] = structuredClone(observations[same])
    else {
      const ids = histories[as], entries = fn => Object.fromEntries(ids.map(i => [hashes[i], fn(i)]))
      observations[as] = { state: expect.state, objects: {}, graph: entries(i => deps[i].map(j => hashes[j])),
        actors: entries(i => actors[i]), heads: as === "merged" ? [hashes[1], hashes[3]] : [hashes[ids.at(-1)]] }
    }
  }
  const pass = { status: "passed", observations }
  check(pass)
  delete observations.converged
  assert.throws(() => check(pass))
  observations.converged = observations.closed
  observations.closed.graph[hashes[4]].unshift(hashes[0]) // redundant edge, unchanged tips and actor order
  assert.throws(() => check(pass))
  // checkBallotHistory runs after the scenario, so this failure has no step.
  index.exitCode = 1
  const path = `closed/graph/${hashes[4]}/0`
  check({ status: "failed", basis, source, observations, path, error: "difference at " + path,
    expected: hashes[1], actual: hashes[0] })
})
