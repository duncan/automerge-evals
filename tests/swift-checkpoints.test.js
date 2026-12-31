import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { putVectors } from "../runner/put-vectors.js"
import { exchangeVectors } from "../runner/exchange-vectors.js"
import { persistenceVectors, registerVectors } from "../runner/register-vectors.js"
import { relayBuild, rust, sha256 } from "../runner/readiness-relay.js"
import { checkpointExit, checkpointPlan, verify } from "../runner/swift-checkpoints.js"
import { readiness } from "../runner/swift-readiness.js"
import { bundle } from "./readiness-inputs.js"

const released = "aa45d17ac92cef2b8ded63b47e65a28dc85e3418"
const capabilities = ["core@1", "changes@1", "binary@1", "conflict-values@1"]
const gap = { suite: "registers", adapter: "swift", version: "0.7.2", status: "unsupported", capabilities }

test("only the exact released build may lack operation IDs or hit the recorded inspection failure", () => {
  const results = Array.from({ length: 32 }, (_, i) => i < 24 ? { status: "passed", id: "chain" } : {
    id: "seeded-42", status: "failed", session: "candidate", stage: "candidate:edit:inspect", error: "inspect: request rejected",
  })
  const baseline = { ...gap, suite: "exchange", status: "failed", results }
  const repeat = { ...gap, suite: "repeat-put" }
  const pass = { adapter: "swift-fork", status: "passed" }
  assert.equal(checkpointExit([baseline, gap, { ...gap, suite: "register-documents" }, repeat, pass], released), 0)
  assert.equal(checkpointExit([baseline, gap], "b".repeat(40)), 1)
  for (const adapter of ["swift-fork", "rust", "rust-0.12.0"]) {
    for (const r of [baseline, gap, repeat, { ...repeat, status: "failed" }]) assert.equal(checkpointExit([{ ...r, adapter }], released), 1)
  }
  for (const change of [{ version: "0.7.3" }, { capabilities: [] }, { capabilities: [...capabilities, "conflicts@1"] },
    { suite: "exchange" }, { status: "failed" }]) assert.equal(checkpointExit([{ ...gap, ...change }], released), 1)
  for (const change of [{ capabilities: capabilities.slice(0, -1) }, { capabilities: [...capabilities, "conflicts@1"] },
    { status: "failed" }]) assert.equal(checkpointExit([{ ...repeat, ...change }], released), 1)
  for (const change of [{ stage: "candidate:edit" }, { session: "rust" }, { id: "resume" }, { error: "inspect: timed out" }]) {
    const copy = structuredClone(baseline)
    Object.assign(copy.results[24], change)
    assert.equal(checkpointExit([copy], released), 1)
  }
  assert.equal(checkpointExit([gap, { status: "infrastructure-error" }], released), 2)
})

// All capabilities absent: this is valid evidence for a blocked gate, not a
// positive adapter test. Build it offline, without any recorded executable.
function archive(t) {
  const parent = bundle(t), review = mkdtempSync(join(tmpdir(), "review-"))
  t.after(() => rmSync(review, { recursive: true, force: true }))
  const upgrade = join(review, "upgrade"), dir = join(review, "checkpoints")
  renameSync(parent.dir, upgrade)
  mkdirSync(dir)
  const write = (file, data) => writeFileSync(join(dir, file), data)
  const lock = readFileSync(join(rust, "Cargo.lock"))
  write("rust-0.12.0.Cargo.lock", lock)
  const { builds, evalsRevision } = parent.index
  const vectors = { exchange: exchangeVectors(42), registers: registerVectors(42), "register-documents": persistenceVectors(42),
    "repeat-put": putVectors(42) }
  const runs = checkpointPlan(builds).map(run => {
    const { suite, adapter, version } = run
    const evidence = { rust: builds.rust.revision, javascript: builds.javascript.revision, vectors: vectors[suite] }
    const raw = JSON.stringify({ format: 1, suite, scope: "scheduled-inputs-only", adapter, version, seed: 42,
      evidence, evidenceSha256: sha256(JSON.stringify(evidence)), capabilities: [], status: "unsupported", results: [] })
    write(run.file, raw)
    return { ...run, sha256: sha256(raw), exitCode: 1 }
  })
  const index = { format: "swift-checkpoints/v2", indexSha256: sha256(readFileSync(join(upgrade, "index.json"))),
    evalsRevision, relay: relayBuild(evalsRevision, lock, "b".repeat(64)), exitCode: 1, runs }
  write("index.json", JSON.stringify(index))
  return { review, upgrade, dir, index, write }
}

test("archived gate exits independently of verification, rendering and strict upgrade", t => {
  const { review, upgrade, dir, index } = archive(t)
  const { reports } = verify(upgrade, dir)
  assert.equal(reports.length, 16)
  assert.equal(index.runs[15].file, "repeat-put_rust-0.12.0.json")
  const { markdown, exitCode } = readiness(review)
  assert.equal(exitCode, 0)
  assert.match(markdown, /Strict upgrade: PASSED[\s\S]*BLOCKED \(exit 1\)[^\n]*16 unsupported/)
  assert.match(markdown, /Checkpoint build.*Repeat put[\s\S]*rust-0\.12\.0 .*unsupported.*unsupported.*unsupported.*unsupported[\s\S]*Replay from/)
  for (const mode of ["verify", "gate"]) {
    const result = spawnSync(process.execPath, ["runner/swift-checkpoints.js", mode, upgrade, dir], { encoding: "utf8" })
    assert.equal(result.status, mode === "gate" ? 1 : 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).checkpointExitCode, 1)
  }
})

test("reject rebindings, dropped commands, altered verdicts, stale digests and linked files", t => {
  const { review, upgrade, dir, index, write } = archive(t)
  for (const edit of [i => { i.format = "swift-checkpoints/v3" }, i => { i.format = "swift-checkpoints/v1" },
    i => { i.indexSha256 = "0".repeat(64) }, i => { i.evalsRevision = "1".repeat(40) },
    i => { i.runs.pop() }, i => { i.runs[0].command[0] = "other" }, i => { i.runs[1].file = "../index.json" },
    i => { i.runs[0].exitCode = 0 }, i => { i.exitCode = 0 }, i => { i.relay.binarySha256 = "" },
    i => { i.runs[0].sha256 = "1".repeat(64) }, i => { i.relay.revision = "b".repeat(40) }]) {
    const altered = structuredClone(index)
    edit(altered)
    write("index.json", JSON.stringify(altered))
    assert.throws(() => verify(upgrade, dir))
  }
  write("index.json", JSON.stringify(index))
  const name = join(dir, index.runs[0].file)
  renameSync(name, name + ".original")
  symlinkSync(name + ".original", name)
  assert.throws(() => verify(upgrade, dir), /regular file/)
  assert.equal(readiness(review).exitCode, 2)
})

test("v1 archives remain reviewable but dropping repeat-put cannot satisfy the current gate", t => {
  const { review, upgrade, dir, index, write } = archive(t)
  index.runs = index.runs.filter(run => run.suite !== "repeat-put")
  write("index.json", JSON.stringify(index))
  assert.throws(() => verify(upgrade, dir))
  index.format = "swift-checkpoints/v1"
  write("index.json", JSON.stringify(index))
  assert.equal(verify(upgrade, dir).reports.length, 12)
  const { markdown, exitCode } = readiness(review)
  assert.equal(exitCode, 0)
  assert.match(markdown, /Historical v1 .*12 unsupported/)
  assert.doesNotMatch(markdown, /Checkpoint build.*Repeat put/)
  const result = spawnSync(process.execPath, ["runner/swift-checkpoints.js", "gate", upgrade, dir], { encoding: "utf8" })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /requires v2/)
})
