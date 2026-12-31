import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { root } from "../runner/schema.js"

// Deliberately circular control, not independent reader evidence. The child must
// never receive a fixture ID, expected answer, companion bytes or a second read.
const stub = `
  import { reconstructBatch, reconstructDocument } from './runner/read-reconstruction.js'
  import { createInterface } from 'node:readline'
  const [mode] = process.argv.slice(1)
  const capabilities = ['read-root-bool@1', 'trace-root-bool@1']
  if (mode === 'none') capabilities.length = 0
  if (mode === 'trace-only') capabilities.shift()
  if (mode === 'ordinary') capabilities.pop()
  let phase = 0
  function reply(r) {
    if (phase++ === 0 && r.op === 'hello') return {ok: {protocol:2, version:'1', capabilities}}
    if (phase === 2 && r.op === 'reset') return {ok:null}
    if (phase !== 3 || Object.keys(r).sort().join() !== 'data,op,trace') process.exit(9)
    if (mode === 'ordinary' && r.trace) process.exit(9)
    try {
      const ok = (r.op === 'readBatch' ? reconstructBatch : reconstructDocument)(r.data)
      if (!r.trace) delete ok.trace
      if (mode === 'bad' && !r.trace && r.op === 'readDocument') {
        if (ok.observation.heads.length) ok.observation.heads = []
        else ok.observation.state['~'.repeat(20000)] = {bool:true}
      }
      return {ok}
    } catch (e) { return {kind:e.kind, error:e.message} }
  }
  for await (const line of createInterface({input:process.stdin})) console.log(JSON.stringify(reply(JSON.parse(line))))
`
function run(mode, options = [], version = "1") {
  const dir = mkdtempSync(join(tmpdir(), "read-checkpoint-"))
  try {
    const file = join(dir, "manifest.json")
    const control = { version, command: [process.execPath, "--input-type=module", "-e", stub, mode] }
    writeFileSync(file, JSON.stringify({ protocol: 2, adapters: { control } }))
    return spawnSync(process.execPath, [root + "automerge-eval", "read-checkpoint", "--adapter", "control",
      "--manifest", file, "--seed", "42", ...options], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("read-checkpoint CLI keeps controls out of passes and archives independently replayable evidence", () => {
  const p = run("complete", ["--json"])
  assert.equal(p.status, 0, p.stderr)
  const report = JSON.parse(p.stdout)
  assert.equal(report.status, "passed")
  const { evidence } = report
  assert.equal(evidence.seed, 42)
  assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(evidence)).digest("hex"))
  assert.equal(report.results.length, 2 * evidence.vectors.length)
  for (const mode of ["ordinary", "trace"]) {
    assert.equal(report.levels[mode].status, "passed")
    for (const route of ["document", "batch"]) {
      const vectors = evidence.vectors.filter(v => v.route === route)
      assert(vectors.some(v => v.id === "atomic-02-null-bool"))
      assert(vectors.some(v => v.id.includes("corpus-v1-42")))
      const valid = vectors.filter(v => v.expected === "valid").length
      assert.deepEqual(report.levels[mode].routes[route], { passed: valid, "control-confirmed": vectors.length - valid })
    }
  }
  const ordinary = run("ordinary")
  assert.equal(ordinary.status, 0, ordinary.stderr)
  const summary = JSON.parse(ordinary.stdout)
  assert.equal(summary.evidenceSha256, report.evidenceSha256)
  assert.equal(summary.levels.trace.status, "unsupported")
  assert(!Object.hasOwn(summary, "evidence"))
})

test("a correct trace cannot rescue an incorrect ordinary route", () => {
  const p = run("bad", ["--json"])
  assert.equal(p.status, 1, p.stderr)
  const report = JSON.parse(p.stdout)
  assert.equal(report.levels.ordinary.status, "failed")
  assert.equal(report.levels.trace.status, "blocked-by-ordinary")
  const huge = report.results.find(row => row.diagnosticBytes > 16384)
  assert.equal(huge.status, "failed")
  assert.match(huge.diagnosticSha256, /^[a-f0-9]{64}$/)
  assert(!p.stdout.includes("~".repeat(20000)))
  assert(report.results.some(row => row.status === "failed" && row.route === "document" && row.path?.includes("heads")))
})

test("absent capabilities, inconsistent claims, bad pins and invalid options do not earn credit", () => {
  for (const [mode, version, code, status] of [
    ["none", "1", 1, "unsupported"], ["trace-only", "1", 1, "failed"], ["complete", "2", 2, "infrastructure-error"],
  ]) {
    const p = run(mode, ["--json"], version)
    assert.equal(p.status, code, p.stderr)
    const report = JSON.parse(p.stdout)
    assert.equal(report.status, status)
    assert.deepEqual(report.results, [])
  }
  for (const args of [["--count", "2"], ["--all"], ["--seed", "2147483648"], ["extra"]]) {
    const p = run("none", args)
    assert.equal(p.status, 2)
    assert.equal(p.stdout, "")
  }
})
