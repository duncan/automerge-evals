// A separate required-coverage gate, never part of the strict upgrade counts.
// Reconstruct commands from the fixed plan. Never execute a saved command.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { checkReport } from "./checkpoint-report.js"
import { buildRustAdapter, createCompanionDirectory } from "./evidence.js"
import { isMain } from "./is-main.js"
import { buildCommand, checkLock, context, executable, parse, read, relay, relayBuild, rust, sha256 } from "./readiness-relay.js"
import { root } from "./schema.js"

const manifest = "generated/head/automerge-swift/Evals/.build/versions.json"
const lockfile = "rust-0.12.0.Cargo.lock"
const current = "swift-checkpoints/v2"
const legacySuites = ["exchange", "registers", "register-documents"]

export function checkpointPlan(builds, format = current) {
  assert(["swift-checkpoints/v1", current].includes(format), "unknown checkpoint format")
  const suites = format === current ? [...legacySuites, "repeat-put"] : legacySuites
  return ["swift", "swift-fork", "rust", relay].flatMap(adapter => suites.map(suite => {
    const version = adapter === relay ? "0.12.0" : builds[adapter].version
    const command = ["./automerge-eval", suite, "--adapter", adapter, "--manifest", manifest, "--seed", "42", "--json"]
    return { suite, adapter, version, command, file: `${suite}_${adapter}.json` }
  }))
}

// A regression floor for the historical reference only. The underlying
// exchange command still fails; no report row or exit is reclassified.
function meetsFloor(report, swiftRevision) {
  if (report.status === "passed") return true
  if (report.adapter !== "swift" || report.version !== "0.7.2" ||
      swiftRevision !== "aa45d17ac92cef2b8ded63b47e65a28dc85e3418") return false
  const caps = report.capabilities ?? []
  if (!["core@1", "binary@1", "changes@1", "conflict-values@1"].every(c => caps.includes(c))) return false
  if (report.suite !== "exchange") return report.status === "unsupported" && !caps.includes("conflicts@1")
  // The release loses leading U+FEFF on read. Require all unaffected routes,
  // and stop even on a different first failure of an affected route.
  return report.status === "failed" && report.results.length === 32 && report.results.every(r =>
    r.status === "passed" || (r.id === "seeded-42" && r.status === "failed" && r.session === "candidate" &&
      r.stage === "candidate:edit:inspect" && r.error === "inspect: request rejected"))
}

export function checkpointExit(reports, swiftRevision) {
  if (reports.some(r => r.status === "infrastructure-error")) return 2
  return reports.every(r => meetsFloor(r, swiftRevision)) ? 0 : 1
}

export function verify(bundle, dir) {
  const { index: parent, indexSha256 } = context(bundle)
  const saved = parse(read(dir, "index.json"))
  const { builds, evalsRevision } = parent
  const historical = relayBuild(evalsRevision, read(dir, lockfile), saved.relay.binarySha256)
  const plan = checkpointPlan(builds, saved.format)
  const reports = []
  const runs = plan.map((item, i) => {
    const raw = read(dir, item.file)
    const report = parse(raw)
    const { exitCode } = saved.runs[i]
    checkReport(report, { ...item, exitCode, rust: builds.rust.revision, javascript: builds.javascript.revision })
    reports.push(report)
    return { ...item, sha256: sha256(raw), exitCode }
  })
  const index = { format: saved.format, indexSha256, evalsRevision, relay: historical,
    exitCode: checkpointExit(reports, builds.swift.revision), runs }
  assert.deepEqual(saved, index, "inconsistent checkpoint index")
  return { index, reports }
}

function capture(bundle, dir) {
  const initial = context(bundle, true)
  const { index: parent, indexSha256 } = initial
  const { builds, evalsRevision } = parent
  const rustc = execFileSync("rustc", ["--version"], { cwd: root, encoding: "utf8" }).trim()
  assert.equal(rustc, parent.environment.rustc, "wrong live rustc version")
  const lock = read(root, rust + "/Cargo.lock")
  checkLock(lock)
  createCompanionDirectory(bundle, dir)
  const write = (file, bytes) => writeFileSync(join(dir, file), bytes, { flag: "wx" })
  write(lockfile, lock)
  buildRustAdapter(buildCommand, executable)
  function live() {
    assert.deepEqual(context(bundle, true), initial, "checkpoint inputs changed")
    checkLock(read(root, rust + "/Cargo.lock"))
    return sha256(read(root, executable))
  }
  const digest = live()
  const runs = [], reports = []
  for (const item of checkpointPlan(builds)) {
    const [exe, ...args] = item.command
    const { error, stdout, status } = spawnSync(exe, args, { cwd: root, maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"] })
    if (error) throw error
    write(item.file, stdout)
    const report = parse(stdout)
    checkReport(report, { ...item, exitCode: status, rust: builds.rust.revision, javascript: builds.javascript.revision })
    reports.push(report)
    runs.push({ ...item, exitCode: status, sha256: sha256(stdout) })
  }
  assert.equal(live(), digest, "historical Rust adapter changed")
  const index = { format: current, indexSha256, evalsRevision,
    relay: relayBuild(evalsRevision, lock, digest), exitCode: checkpointExit(reports, builds.swift.revision), runs }
  write("index.json", JSON.stringify(index, null, 2) + "\n")
}

if (isMain(import.meta)) {
  try {
    const [mode, bundle, dir, ...extra] = process.argv.slice(2)
    if (!["capture", "verify", "gate"].includes(mode) || !bundle || !dir || extra.length)
      throw Error("usage: node runner/swift-checkpoints.js capture BUNDLE NEW_DIR | verify BUNDLE DIR | gate BUNDLE DIR")
    if (mode === "capture") capture(resolve(bundle), resolve(dir))
    const { index, reports } = verify(bundle, dir)
    if (mode !== "verify") assert.equal(index.format, current, "current gate requires v2 repeat-put coverage")
    console.log(JSON.stringify({ integrity: "verified", checkpointExitCode: index.exitCode,
      results: reports.map(({ suite, adapter, status, passed, scheduled }) => ({ suite, adapter, status, passed, scheduled })) }))
    if (mode !== "verify") process.exitCode = index.exitCode
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
