// A single three-build journey. Neither upgrade nor pair results can replace it.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { checkHistory, compare, compareObservations, Difference } from "./evaluate.js"
import { createCompanionDirectory, evidenceContext } from "./evidence.js"
import { isMain } from "./is-main.js"
import { checkBallotHistory } from "./migration.js"
import { root, validate, validateScenario } from "./schema.js"

const relay = "rust-0.12.0", adapters = ["swift", relay, "swift-fork"]
const revision = "1755d0dbd9a467cb849cf08a5c86e207835f5533"
const rust = "adapters/rust/versions/0.12.0"
const executable = rust + "/target/debug/automerge-eval-rust"
const buildCommand = ["cargo", "build", "--locked", "--manifest-path", rust + "/Cargo.toml",
  "--target-dir", rust + "/target", "--message-format=json-render-diagnostics"]
const manifest = "generated/head/automerge-swift/Evals/.build/versions.json"
const command = ["node", "runner/migration.js", "--manifest", manifest, ...adapters]
const scenarioPath = "migrations/offline-votes.json"
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
const parse = bytes => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))

// Freeze the exact scenario and complete dependency lock for offline v1 readers.
function inputs(lock, ballot) {
  assert.equal(sha256(lock), "4b1183485da9ec023378ded7ea6ca33efdd8c665763153b7b1db68c8705af785", "wrong relay lock")
  assert.equal(sha256(ballot), "ede45baf1fc829e9544f2502374973bce5cce785dd322898614d890b83a61fbb", "wrong ballot")
  return validateScenario(parse(ballot), { migration: true })
}

function read(dir, name) {
  const path = join(dir, name)
  assert(lstatSync(path).isFile(), `not a regular file: ${name}`)
  return readFileSync(path)
}

function context(bundle, live = false) {
  const parent = evidenceContext(bundle, { live })
  for (const file of ["versions.json", "fork-manifest.json"]) {
    const bytes = read(bundle, file)
    assert.equal(sha256(bytes), parent.index.sha256[file])
    assert.deepEqual(parse(bytes).builds[relay], {
      family: "rust", command: [executable], package: "automerge", version: "0.12.0", tag: "rust/automerge-0.12.0",
      revision, source: "https://crates.io/crates/automerge/0.12.0",
    }, `wrong relay in ${file}`)
  }
  return parent
}

// Replay the checks for which the report carries observations, up to and
// including the first difference. Changes steps retain counts only on failure.
function outcome(s, row) {
  const { status, observations, step, error, crash } = row
  if (status === "unsupported") {
    const missing = row.reason.split(", ")
    assert.deepEqual(missing, s.requires.filter(c => missing.includes(c)), "invalid missing capabilities")
    return { status, observations: {}, reason: row.reason }
  }
  const checks = {}
  const failure = { basis: s.basis, source: s.source }
  // A rejection or infrastructure error during hello/reset has no step;
  // the final ballot history assertion also has none, but has a path.
  const complete = status === "passed" || (step === undefined && row.path !== undefined)
  const end = complete ? s.steps.length : step ?? 0
  let position = {}
  try {
    for (const [i, operation] of s.steps.slice(0, end).entries()) {
      const { op, as, same, expect } = operation
      position = { step: i + 1, operation }
      if (op === "check" && (step !== i + 1 || row.path !== undefined)) {
        const value = checks[as] = observations[as]
        // inspect() may omit conflicts when using value sets or neither capability.
        validate("observation", { conflicts: {}, ...value })
        checkHistory(value)
        if (same) compareObservations(checks[same], value, as)
        if (expect) {
          compare(expect.state, value.state, as + "/state")
          if (expect.headCount !== undefined) compare(expect.headCount, value.heads.length, as + "/headCount")
          if (expect.changeCount !== undefined) compare(expect.changeCount, Object.keys(value.graph).length, as + "/changeCount")
        }
      }
      if (step === i + 1 && op === "changes" && row.path !== undefined) {
        assert(Number.isSafeInteger(row.actual) && row.actual >= 0)
        compare(operation.count, row.actual, as + "/count")
      }
    }
    if (complete) {
      position = {}
      checkBallotHistory(checks)
    }
  } catch (e) {
    if (!(e instanceof Difference)) throw e
    return { status: "failed", observations: checks, ...position, ...failure, ...e, error: e.message }
  }
  if (status === "passed") return { status, observations: checks }
  assert(typeof error === "string" && error.trim(), "missing migration diagnostic")
  if (status === "infrastructure-error") {
    if (crash !== undefined) assert(typeof crash === "string" && crash.trim())
    return { status, observations: checks, ...position, error, ...(crash && { crash }) }
  }
  return { status: "failed", observations: checks, ...position, ...failure, error, expected: "operation accepted", actual: error }
}

function derive({ index: parent, indexSha256 }, lock, ballot, raw, binarySha256) {
  const s = inputs(lock, ballot)
  assert.match(binarySha256, /^[a-f0-9]{64}$/, "invalid relay executable digest")
  const report = parse(raw), [row] = report.results
  const versions = [parent.builds.swift.version, "0.12.0", parent.builds["swift-fork"].version]
  const reproduce = ["npm", "run", "migration", "--", ...command.slice(2)].join(" ")
  const result = { id: s.id, adapters, versions, reproduce, ...outcome(s, row) }
  assert.deepEqual(report, { format: 1, summary: { [result.status]: 1 }, results: [result] }, "inconsistent migration report")
  const index = { format: "swift-migration/v1", indexSha256, evalsRevision: parent.evalsRevision,
    scenario: { path: scenarioPath, source: s.source, sha256: sha256(ballot) },
    relay: { name: relay, version: "0.12.0", revision, adapterRevision: parent.evalsRevision,
      buildCommand, executable, binarySha256, lockSha256: sha256(lock) },
    command, exitCode: result.status === "passed" ? 0 : 1, sha256: sha256(raw) }
  return { index, report }
}

export function verify(bundle, dir) {
  const parent = context(bundle)
  const index = parse(read(dir, "index.json"))
  const expected = derive(parent, read(dir, "rust-0.12.0.Cargo.lock"), read(dir, "offline-votes.json"),
    read(dir, "migration.json"), index.relay.binarySha256)
  assert.deepEqual(index, expected.index, "inconsistent migration index")
  return expected
}

function capture(bundle, dir) {
  const initial = context(bundle, true)
  const rustc = execFileSync("rustc", ["--version"], { cwd: root, encoding: "utf8" }).trim()
  assert.equal(rustc, initial.index.environment.rustc, "wrong live rustc version")
  const lock = read(root, rust + "/Cargo.lock"), ballot = read(root, scenarioPath)
  inputs(lock, ballot)
  createCompanionDirectory(bundle, dir)
  const messages = execFileSync(buildCommand[0], buildCommand.slice(1),
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", 2] })
  const executables = messages.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(m => m.reason === "compiler-artifact" && m.target.name === "automerge-eval-rust" && m.target.kind.includes("bin"))
    .map(m => m.executable)
  assert.deepEqual(executables, [join(root, executable)], "expected one Cargo executable at the pinned relay path")
  function live() {
    assert.deepEqual(context(bundle, true), initial, "migration inputs changed")
    inputs(read(root, rust + "/Cargo.lock"), read(root, scenarioPath))
    return sha256(read(root, executable))
  }
  const digest = live()
  const run = spawnSync(command[0], command.slice(1), { cwd: root, stdio: ["ignore", "pipe", "inherit"] })
  if (run.error) throw run.error
  assert.equal(live(), digest, "relay executable changed")
  const write = (name, bytes) => writeFileSync(join(dir, name), bytes, { flag: "wx" })
  write("migration.json", run.stdout)
  write("rust-0.12.0.Cargo.lock", lock)
  write("offline-votes.json", ballot)
  const { index } = derive(initial, lock, ballot, run.stdout, digest)
  assert.equal(run.status, index.exitCode, "wrong migration exit")
  write("index.json", JSON.stringify(index, null, 2) + "\n")
}

if (isMain(import.meta)) {
  try {
    const [mode, bundle, dir, ...extra] = process.argv.slice(2)
    if (!["capture", "verify"].includes(mode) || !bundle || !dir || extra.length)
      throw Error("usage: node runner/swift-migration.js capture BUNDLE NEW_DIR | verify BUNDLE DIR")
    if (mode === "capture") capture(resolve(bundle), resolve(dir))
    const { index, report } = verify(bundle, dir)
    console.log(JSON.stringify({ integrity: "verified", status: report.results[0].status, migrationExitCode: index.exitCode }))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
