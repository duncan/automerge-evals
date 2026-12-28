// A portable bundle for one strict Swift upgrade. Only capture executes code;
// verification reads fixed filenames and never runs commands from an archive.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { isMain } from "./is-main.js"
import { indexUpgrade } from "./failure-attribution.js"
import { deriveBuilds } from "./readiness-builds.js"
import { root } from "./schema.js"
import { summarizeUpgrade } from "./upgrade.js"

const fork = "generated/head/automerge-swift"
const release = "adapters/swift/.build/checkouts/automerge-swift"
const manifest = fork + "/Evals/.build/versions.json"
const inputs = {
  "versions.json": "versions.json",
  "fork-manifest.json": manifest,
  "Package.resolved": "adapters/swift/Package.resolved",
  "swift.Cargo.lock": release + "/rust/Cargo.lock",
  "fork.Cargo.lock": fork + "/rust/Cargo.lock",
  "rust.Cargo.lock": "adapters/rust/Cargo.lock",
  "javascript.package-lock.json": "adapters/javascript/package-lock.json",
  "package-lock.json": "package-lock.json",
}
const files = [...Object.keys(inputs), "catalog.json", "upgrade.json"]
const peers = ["rust", "javascript"]
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
const command = (id, candidate = "swift-fork") => ["./automerge-eval", "upgrade", "--manifest", manifest,
  "--baseline", "swift", "--candidate", candidate, ...peers.flatMap(name => ["--peer", name]),
  ...(id === null ? [] : ["--id", id]), "--json"]
const digests = contents => Object.fromEntries(files.map(name => [name, sha256(contents[name])]))

export function checkUpgrade(run, builds, catalog, report) {
  checkStrict("swift-fork", run, builds, catalog, report)
}

// Only the two pinned peers can be reference candidates, in this order.
export function referencePlan({ index: { upgrade: { id }, builds }, catalog }) {
  if (id !== null) assert.match(id, /^[a-zA-Z][a-zA-Z0-9._-]*$/, "invalid scenario ID")
  return peers.map(candidate => ({
    run: { candidate, file: candidate + ".json", command: command(id, candidate) },
    check: (run, report) => checkStrict(candidate, { ...run, id }, builds, catalog, report),
  }))
}

// Read the case roster saved at capture, not today's scenarios. A suite and
// direction are part of the row key: a pass as writer can't replace a reader.
function checkStrict(candidate, run, builds, catalog, report) {
  const { id } = run
  assert(id === null || (typeof id === "string" && id.length), "invalid selection")
  assert.deepEqual(run.command, command(id, candidate), "unexpected upgrade command")
  assert(!Object.hasOwn(report, "policy"), "expected strict upgrade only")
  function identity(name) {
    const { version, revision } = builds[name]
    return { name, version, revision }
  }
  assert.deepEqual(report.baseline, identity("swift"))
  assert.deepEqual(report.candidate, identity(candidate))
  assert.deepEqual(report.peers, peers.map(identity))
  indexUpgrade(report) // validate sides, outcomes, transitions, duplicate keys and failure evidence
  assert(Array.isArray(catalog) && catalog.length, "missing scenario catalog")
  const ids = new Set(), expected = []
  for (const entry of catalog) {
    assert(typeof entry.id === "string" && entry.id && !ids.has(entry.id), "invalid or duplicate catalog ID")
    ids.add(entry.id)
    if (id !== null && entry.id !== id) continue
    assert(typeof entry.interop === "boolean" && typeof entry.fixture === "boolean", "invalid catalog entry")
    if (entry.interop) {
      expected.push([entry.id, "self", undefined])
      for (const peer of peers) expected.push([entry.id, "writer", peer], [entry.id, "reader", peer])
    } else expected.push([entry.id, "scenario", undefined])
    if (entry.fixture) expected.push([entry.id, "fixture", undefined])
  }
  assert.deepEqual(report.results.map(r => [r.id, r.suite, r.peer]), expected, "upgrade rows do not match selection")
  const { summary, exitCode } = summarizeUpgrade(report.results)
  assert.deepEqual(report.summary, summary, "wrong upgrade counts")
  assert.equal(report.exitCode, exitCode, "wrong strict verdict")
  assert.equal(run.exitCode, exitCode, "process exit disagrees with strict verdict")
}

const binaries = {
  swift: "adapters/swift/.build/debug/automerge-eval-swift",
  "swift-fork": fork + "/Evals/.build/debug/automerge-eval-swift",
  rust: "adapters/rust/target/debug/automerge-eval-rust",
  javascript: "adapters/javascript/main.js",
  wasm: "adapters/javascript/node_modules/@automerge/automerge/dist/mjs/wasm_bindgen_output/nodejs/automerge_wasm_bg.wasm",
}
const tools = ["platform", "arch", "node", "swift", "rustc", "forkRustc"]

function readEvidence(dir, expectedRevision) {
  function read(name) {
    const path = join(dir, name)
    assert(lstatSync(path).isFile(), `not a regular file: ${name}`)
    return readFileSync(path)
  }
  const rawIndex = read("index.json")
  const index = JSON.parse(rawIndex)
  assert.equal(index.format, "swift-evidence/v1", "unknown evidence format")
  if (expectedRevision !== undefined) assert.equal(index.evalsRevision, expectedRevision, "wrong evals revision")
  for (const key of tools) assert(typeof index.environment[key] === "string" && index.environment[key].trim(), `missing ${key}`)
  for (const name of Object.keys(binaries)) assert.match(index.binaryDigests[name], /^[a-f0-9]{64}$/, `invalid digest: ${name}`)
  const contents = Object.fromEntries(files.map(name => [name, read(name)]))
  assert.deepEqual(index.sha256, digests(contents), "artifact digest mismatch")
  const inputs = Object.fromEntries(files.map(name => [name, contents[name].toString("utf8")]))
  assert.deepEqual(index.builds, deriveBuilds(inputs, index.evalsRevision), "inconsistent build identities")
  const report = JSON.parse(inputs["upgrade.json"])
  const catalog = JSON.parse(inputs["catalog.json"])
  checkUpgrade(index.upgrade, index.builds, catalog, report)
  return { index, report, catalog, indexSha256: sha256(rawIndex) }
}

export function verify(dir, expectedRevision) {
  const { index, report } = readEvidence(dir, expectedRevision)
  return { index, report }
}

export function createCompanionDirectory(bundleDir, dir) {
  // A sibling path on a case-insensitive volume may actually alias the bundle.
  const bundle = statSync(bundleDir)
  for (let parent = realpathSync(dirname(dir)); ; parent = dirname(parent)) {
    const { dev, ino } = statSync(parent)
    assert(dev !== bundle.dev || ino !== bundle.ino, "write outside the bundle")
    if (parent === dirname(parent)) break
  }
  mkdirSync(dir)
}

// Companion captures check this before and after their commands. Offline readers
// can match the exact parent index without the original checkout or executables.
export function evidenceContext(dir, { live = false, includeUpgrade = false } = {}) {
  const { index, indexSha256, report, catalog } = readEvidence(dir)
  if (live) {
    const current = snapshot()
    assert.equal(current.evalsRevision, index.evalsRevision, "wrong live evals revision")
    const { platform, arch, node } = index.environment
    assert.deepEqual([process.platform, process.arch, process.version], [platform, arch, node], "live runtime changed")
    assert.deepEqual(current.builds, index.builds, "live builds differ from evidence")
    assert.deepEqual(current.binaryDigests, index.binaryDigests, "live adapter files differ from evidence")
    for (const [file, text] of Object.entries(current.contents)) {
      assert.equal(sha256(text), index.sha256[file], `live input changed: ${file}`)
    }
  }
  return includeUpgrade ? { index, indexSha256, report, catalog } : { index, indexSha256 }
}

function text(exe, ...args) {
  return execFileSync(exe, args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim()
}
function checkout(path) {
  assert(!text("git", "-C", path, "status", "--porcelain"), `dirty checkout: ${path}`)
  return text("git", "-C", path, "rev-parse", "HEAD")
}
function snapshot() {
  const evalsRevision = checkout(".")
  const contents = Object.fromEntries(Object.entries(inputs).map(([name, path]) => [name, readFileSync(join(root, path), "utf8")]))
  const builds = deriveBuilds(contents, evalsRevision)
  assert.equal(checkout(release), builds.swift.revision, "wrong SwiftPM checkout")
  assert.equal(checkout(fork), builds["swift-fork"].revision, "wrong fork checkout")
  const { adapters, builds: extras } = JSON.parse(contents["fork-manifest.json"])
  assert.deepEqual(extras["swift-fork"].command, [join(root, binaries["swift-fork"]), builds["swift-fork"].version])
  for (const name of ["swift", "rust"]) assert.deepEqual(adapters[name].command, [binaries[name]])
  assert.deepEqual(adapters.javascript.command, ["node", binaries.javascript])
  const binaryDigests = Object.fromEntries(Object.entries(binaries).map(([name, path]) => [name, sha256(readFileSync(join(root, path)))]))
  return { contents, evalsRevision, builds, binaryDigests }
}

export function rustBuildCommand(dir) {
  return ["cargo", "build", "--locked", "--manifest-path", dir + "/Cargo.toml",
    "--target-dir", dir + "/target", "--message-format=json-render-diagnostics"]
}

export function buildRustAdapter(command, executable) {
  // build.target (including CARGO_BUILD_TARGET) can add a target triple
  // below --target-dir, leaving a stale binary where the manifest points.
  const messages = execFileSync(command[0], command.slice(1),
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", 2] })
  const executables = messages.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(m => m.reason === "compiler-artifact" && m.target.name === "automerge-eval-rust" && m.target.kind.includes("bin"))
    .map(m => m.executable)
  assert.deepEqual(executables, [join(root, executable)],
    "expected one Cargo executable at the pinned adapter path; check CARGO_BUILD_TARGET and build.target")
}

function capture(dir, id) {
  // Pinned adapter revisions come from this checkout, not the binaries' hello
  // versions. Don't label an old executable with a new evals commit.
  const revision = checkout(".")
  const options = { cwd: root, stdio: ["ignore", 2, 2] }
  buildRustAdapter(rustBuildCommand("adapters/rust"), binaries.rust)
  execFileSync("swift", ["build", "--package-path", "adapters/swift", "--scratch-path", "adapters/swift/.build",
    "--disable-automatic-resolution"], options)
  const initial = snapshot()
  assert.equal(initial.evalsRevision, revision, "evals checkout changed during build")
  const { evalsRevision, builds, binaryDigests } = initial
  const environment = { platform: process.platform, arch: process.arch, node: process.version,
    swift: text("swift", "--version"), rustc: text("rustc", "--version"), forkRustc: text("rustc", "+1.100.0", "--version") }
  const catalog = JSON.parse(text("./automerge-eval", "list", "--json"))
    .map(s => ({ id: s.id, interop: s.category === "interop", fixture: Boolean(s.fixture) }))
  assert(id === null || catalog.some(s => s.id === id), "unknown scenario ID")
  const argv = command(id)
  const run = spawnSync(argv[0], argv.slice(1), { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] })
  if (run.error) throw run.error
  assert.deepEqual(snapshot(), initial, "build inputs changed during capture")
  const contents = { ...initial.contents, "catalog.json": JSON.stringify(catalog) + "\n", "upgrade.json": run.stdout }
  const index = { format: "swift-evidence/v1", evalsRevision, builds, binaryDigests, environment,
    upgrade: { id, command: argv, exitCode: run.status }, sha256: digests(contents) }
  mkdirSync(dir) // Never overwrite another run. Write the index last.
  for (const name of files) writeFileSync(join(dir, name), contents[name])
  checkUpgrade(index.upgrade, builds, catalog, JSON.parse(run.stdout))
  writeFileSync(join(dir, "index.json"), JSON.stringify(index, null, 2) + "\n")
}

if (isMain(import.meta)) {
  try {
    const [mode, path, flag, value, ...extra] = process.argv.slice(2)
    const capturing = mode === "capture"
    if ((!capturing && mode !== "verify") || !path || extra.length ||
        (flag !== undefined && (flag !== (capturing ? "--id" : "--evals-revision") || !value)))
      throw Error("usage: evidence capture DIR [--id ID] | verify DIR [--evals-revision SHA]")
    const dir = resolve(path)
    if (capturing) capture(dir, value ?? null)
    const { index, report } = verify(dir, capturing ? undefined : value)
    console.log(JSON.stringify({ evalsRevision: index.evalsRevision, id: index.upgrade.id, integrity: "verified",
      summary: report.summary, strictExitCode: report.exitCode }))
    if (capturing) process.exitCode = report.exitCode
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
