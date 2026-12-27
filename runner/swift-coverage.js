// Companion evidence, not an upgrade verdict. Never execute commands or open
// report paths supplied by an archive, including during live capture.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { generate } from "../generators/random.js"
import { evidenceContext } from "./evidence.js"
import { root } from "./schema.js"

const manifest = "generated/head/automerge-swift/Evals/.build/versions.json"
const swift = ["swift", "swift-fork"]
const names = [...swift, "rust", "javascript"]
const statuses = ["passed", "unsupported", "skipped", "expected-failure", "failed", "infrastructure-error"]
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
const seeds = Array.from({ length: 10 }, (_, i) => 42 + i)
// Freeze the v1 roster for offline readers. Capture checks the actual generators.
const sources = {
  rich: "generators/random.js v3 (rich)",
  values: "generators/values.js v2 (values)",
  pastvalues: "generators/values.js v1 (pastvalues)",
}

export function coveragePlan(catalog, live = false) {
  for (const entry of catalog)
    assert(typeof entry.interop === "boolean" && typeof entry.fixture === "boolean", "invalid catalog entry")
  const plan = []
  function add(scope, adapters, args, ids, generator) {
    assert(ids.length && new Set(ids).size === ids.length, `empty or duplicate IDs: ${scope}`)
    const selector = adapters.length === 1 ? "--adapter" : "--pair"
    const command = ["./automerge-eval", ...args, selector, adapters.join(","), "--manifest", manifest, "--json"]
    const file = [scope, ...adapters].join("_") + ".json"
    plan.push({ ids, run: { scope, adapters, file, command, ...generator } })
  }
  const ids = predicate => catalog.filter(predicate).map(s => s.id)
  for (const name of swift) {
    add("run", [name], ["run"], ids(s => !s.interop))
    add("fixtures", [name], ["fixtures", "run"], ids(s => s.fixture))
  }
  const generated = ["rich", "disjoint-rich", "values", "pastvalues"].map(scope => {
    const disjoint = scope === "disjoint-rich", profile = disjoint ? "rich" : scope
    const args = ["generate", "--seed", String(seeds[0]), "--count", String(seeds.length), "--profile", profile]
    if (disjoint) args.push("--disjoint")
    const ids = seeds.map(seed => `${scope}-${seed}`)
    let source = sources[profile]
    if (live) {
      const schedules = seeds.map(seed => generate(seed, { profile, disjoint }))
      source = schedules[0].source
      assert.equal(source, sources[profile], "generator changed since swift-coverage/v1")
      assert.deepEqual(schedules.map(s => s.id), ids)
    }
    return { scope, args, ids, generator: { profile, disjoint, source } }
  })
  for (const writer of names) for (const reader of names) {
    const pair = [writer, reader]
    if (!pair.some(name => swift.includes(name))) continue
    add("interop", pair, ["interop"], ids(s => s.interop))
    for (const g of generated) add(g.scope, pair, g.args, g.ids, g.generator)
  }
  return plan
}

function read(dir, file, digest) {
  const path = join(dir, file)
  assert(lstatSync(path).isFile(), `not a regular file: ${file}`)
  const bytes = readFileSync(path)
  if (file !== "index.json") assert.equal(sha256(bytes), digest, `digest mismatch: ${file}`)
  return JSON.parse(bytes)
}

function catalog(bundle, index) {
  return read(bundle, "catalog.json", index.sha256["catalog.json"])
}

function check({ run, ids }, builds, report, exitCode) {
  const { adapters, file } = run
  const versions = adapters.map(name => builds[name].version)
  assert.equal(report.format, 1, file)
  assert.deepEqual(report.results.map(row => row.id), ids, `wrong IDs: ${file}`)
  const summary = {}
  for (const [i, row] of report.results.entries()) {
    assert.deepEqual(row.adapters, adapters, `wrong participants: ${file}`)
    assert.deepEqual(row.versions, versions, `wrong versions: ${file}`)
    if (run.profile) assert.equal(row.seed, seeds[i], `wrong seed: ${file}`)
    assert(typeof row.reproduce === "string" && row.reproduce.trim(), `missing reproduction: ${file}`)
    assert(statuses.includes(row.status), `unknown status: ${file}`)
    summary[row.status] = (summary[row.status] ?? 0) + 1
  }
  assert.deepEqual(report.summary, summary, `wrong counts: ${file}`)
  assert.equal(exitCode, summary.failed || summary["infrastructure-error"] ? 1 : 0, `wrong exit: ${file}`)
}

function capture(bundle, dir) {
  const initial = evidenceContext(bundle, { live: true })
  const { index, indexSha256 } = initial
  const plan = coveragePlan(catalog(bundle, index), true)
  assert(!(realpathSync(dirname(dir)) + sep).startsWith(realpathSync(bundle) + sep), "write outside the bundle")
  mkdirSync(dir)
  const runs = []
  for (const item of plan) {
    const { run } = item
    const [exe, ...args] = run.command
    const result = spawnSync(exe, args, { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] })
    if (result.error) throw result.error
    writeFileSync(join(dir, run.file), result.stdout, { flag: "wx" })
    check(item, index.builds, JSON.parse(result.stdout), result.status)
    runs.push({ ...run, exitCode: result.status, sha256: sha256(result.stdout) })
  }
  assert.deepEqual(evidenceContext(bundle, { live: true }), initial, "evidence changed during capture")
  const output = { format: "swift-coverage/v1", indexSha256, evalsRevision: index.evalsRevision, runs }
  writeFileSync(join(dir, "index.json"), JSON.stringify(output, null, 2) + "\n", { flag: "wx" })
}

export function verify(bundle, dir) {
  const { index: parent, indexSha256 } = evidenceContext(bundle)
  const index = read(dir, "index.json")
  assert.equal(index.format, "swift-coverage/v1")
  assert.equal(index.indexSha256, indexSha256, "wrong source index")
  assert.equal(index.evalsRevision, parent.evalsRevision, "wrong evals revision")
  const plan = coveragePlan(catalog(bundle, parent))
  assert(Array.isArray(index.runs) && index.runs.length === plan.length, "wrong command count")
  const reports = plan.map((item, i) => {
    const { sha256, exitCode, ...run } = index.runs[i]
    assert.deepEqual(run, item.run, `wrong command or scope: ${item.run.file}`)
    const report = read(dir, item.run.file, sha256)
    check(item, parent.builds, report, exitCode)
    return report
  })
  return { index, reports }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, bundle, dir, ...extra] = process.argv.slice(2)
    if (!["capture", "verify"].includes(mode) || !bundle || !dir || extra.length)
      throw Error("usage: node runner/swift-coverage.js capture BUNDLE NEW_DIR | verify BUNDLE DIR")
    if (mode === "capture") capture(resolve(bundle), resolve(dir))
    const { index } = verify(bundle, dir)
    console.log(JSON.stringify({ integrity: "verified", evalsRevision: index.evalsRevision, commands: index.runs.length }))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
