import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import test from "node:test"
import { readiness } from "../runner/swift-readiness.js"
import { evidenceContext, verify } from "../runner/evidence.js"
import { coveragePlan, verify as verifyCoverage } from "../runner/swift-coverage.js"
import { verify as verifyNative } from "../runner/swift-native.js"
import { verify as verifyMigration } from "../runner/swift-migration.js"
import { verify as verifyAttribution } from "../runner/swift-attribution.js"
import { inputs, probe, revision } from "./readiness-inputs.js"

// Exercise the actual CLI on both CI platforms without a Swift installation.
// Seed stale executables. Only successful locked builds replace them.
function checkout(t, extra = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "capture-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const path of ["runner", "schemas", "package.json", "package-lock.json"])
    cpSync(path, join(root, path), { recursive: true })
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir")
  function put(path, data, mode = 0o644) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), data, { mode })
  }
  const tool = (path, body) => put(path, `#!/bin/sh\nset -e\n${body}\n`, 0o755)
  const files = inputs()
  const fork = "generated/head/automerge-swift", release = "adapters/swift/.build/checkouts/automerge-swift"
  const swift = "adapters/swift/.build/debug/automerge-eval-swift", rust = "adapters/rust/target/debug/automerge-eval-rust"
  put("versions.json", files["versions.json"])
  put(`${fork}/Evals/.build/versions.json`, files["fork-manifest.json"].replace("/checkout/", `${root}/${fork}/`))
  put(`${fork}/Evals/.build/debug/automerge-eval-swift`, "fork")
  put(`${fork}/rust/Cargo.lock`, files["fork.Cargo.lock"])
  put(`${release}/rust/Cargo.lock`, files["swift.Cargo.lock"])
  put("adapters/swift/Package.resolved", files["Package.resolved"])
  put("adapters/rust/Cargo.lock", files["rust.Cargo.lock"])
  put("adapters/javascript/package-lock.json", files["javascript.package-lock.json"])
  put("adapters/javascript/main.js", "adapter")
  put("adapters/javascript/node_modules/@automerge/automerge/dist/mjs/wasm_bindgen_output/nodejs/automerge_wasm_bg.wasm", "module")
  put(swift, "stale")
  put(rust, "stale")
  const { adapters, builds } = JSON.parse(files["fork-manifest.json"])
  tool("git", `if [ "$3" = status ]; then
    if [ "$FAULT" = dirty ]; then echo ' M changed'; fi
  elif [ "$2" = '${release}' ]; then
    if [ "$FAULT" = swiftpm ]; then echo wrong; else echo ${adapters.swift.revision}; fi
  elif [ "$2" = '${fork}' ]; then echo ${revision}
  elif [ "$FAULT" = moved ] && [ -f built ]; then echo ${"b".repeat(40)}
  else echo ${"a".repeat(40)}; fi`)
  tool("rustc", "echo rustc")
  for (const [exe, flag, output] of [["swift", "--disable-automatic-resolution", swift], ["cargo", "--locked", rust]]) {
    tool(exe, `if [ "$1" = build ]; then
      case " $* " in *" ${flag} "*) ;; *) exit 3 ;; esac
      if [ "$FAULT" = ${exe} ]; then echo 'compile failed' >&2; exit 1; fi
      touch built
      if [ "${exe}" = cargo ]; then
        if [ "$FAULT" = noArtifact ]; then exit 0; fi
        dir="$PWD"
        if [ "$FAULT" = redirected ]; then dir="$PWD/other"; fi
        echo '{"reason":"compiler-artifact","target":{"name":"automerge-eval-rust","kind":["bin"]},"executable":"'"$dir"'/${rust}"}'
        if [ "$FAULT" = redirected ]; then exit 0; fi
      fi
      if [ "${exe}" = swift ] && [ -f probe.sh ]; then
        rm -f '${output}'
        cp probe.sh '${output}'
      else printf fresh > '${output}'; fi
    else echo version; fi`)
  }
  const identity = name => {
    const { version, revision } = adapters[name] ?? builds[name]
    return { name, version, revision }
  }
  const side = name => ({ id: "sample", adapters: [name], versions: [identity(name).version], reproduce: "example" })
  const report = { format: 1, baseline: identity("swift"), candidate: identity("swift-fork"),
    peers: [identity("rust"), identity("javascript")], exitCode: 1, summary: { "coverage-lost": 1 },
    results: [{ suite: "scenario", id: "sample", transition: "coverage-lost", from: "passed", to: "unsupported",
      before: { ...side("swift"), status: "passed" }, after: { ...side("swift-fork"), status: "unsupported" } }] }
  const catalog = [{ id: "sample" }, ...extra]
  tool("automerge-eval", `if [ "$1" = list ]; then echo '${JSON.stringify(catalog)}'; exit 0; fi
    if [ "$FAULT" = drift ]; then echo changed > '${swift}'; fi
    echo '${JSON.stringify(report)}'
    exit 1`)
  return (fault, probeScript) => {
    if (probeScript) tool("probe.sh", probeScript)
    const dir = join(root, "out-" + fault)
    rmSync(join(root, "built"), { force: true })
    const env = { ...process.env, PATH: root + delimiter + process.env.PATH, FAULT: fault }
    const run = args => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env })
    const live = (fault = "none") => {
      env.FAULT = fault
      return run(["--input-type=module", "-e",
        'import { evidenceContext } from "./runner/evidence.js"; evidenceContext(process.argv[1], {live:true})', dir])
    }
    const filter = extra.length ? ["--id", "sample"] : []
    return { ...run(["runner/evidence.js", "capture", dir, ...filter]), dir, live, put, root, run, tool }
  }
}

test("capture rebuilds both adapters before fingerprinting and returns the strict exit code", t => {
  const { status, stderr, stdout, dir } = checkout(t)("none")
  assert.equal(status, 1, stderr)
  assert.equal(JSON.parse(stdout).strictExitCode, 1)
  const { index } = verify(dir)
  const fresh = createHash("sha256").update("fresh").digest("hex")
  assert.equal(index.binaryDigests.swift, fresh)
  assert.equal(index.binaryDigests.rust, fresh)
})

test("capture refuses stale binaries, dirty or wrong checkouts, and mid-run changes", t => {
  const run = checkout(t)
  for (const [fault, reason] of [["cargo", /compile failed/], ["swift", /compile failed/],
    ["redirected", /Cargo executable/], ["noArtifact", /Cargo executable/],
    ["moved", /evals checkout changed during build/], ["dirty", /dirty checkout/], ["swiftpm", /wrong SwiftPM checkout/], ["drift", /build inputs changed/]]) {
    const { status, stderr, dir } = run(fault)
    assert.equal(status, 2, fault)
    assert.match(stderr, reason)
    assert(!existsSync(join(dir, "index.json")))
  }
})

test("companions bind to the exact index and live inputs; offline reading needs neither build", t => {
  const { dir, live, put } = checkout(t)("none")
  const offline = evidenceContext(dir)
  assert.equal(live().status, 0)
  assert.match(live("moved").stderr, /wrong live evals revision/)
  for (const key of ["node", "platform", "arch"]) {
    const runtime = structuredClone(offline.index)
    runtime.environment[key] = "other"
    writeFileSync(join(dir, "index.json"), JSON.stringify(runtime))
    assert.match(live().stderr, /live runtime changed/, key)
  }
  writeFileSync(join(dir, "index.json"), JSON.stringify(offline.index, null, 2) + "\n")
  put("adapters/javascript/main.js", "changed")
  assert.match(live().stderr, /live adapter files differ/)
  put("adapters/javascript/main.js", "adapter")
  put("package-lock.json", "{}")
  assert.match(live().stderr, /live input changed: package-lock.json/)
  assert.deepEqual(evidenceContext(dir), offline)
  writeFileSync(join(dir, "index.json"), JSON.stringify(offline.index))
  assert.notEqual(evidenceContext(dir).indexSha256, offline.indexSha256)
})

test("verification through a symlinked directory cannot silently succeed", t => {
  const tmp = mkdtempSync(join(tmpdir(), "evidence-link-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  symlinkSync(resolve("runner"), join(tmp, "alias"), "dir")
  for (const cli of ["failure-attribution", "migration", "results", "format-results"]) {
    const result = spawnSync(process.execPath, [join(tmp, "alias", cli + ".js"), "--not-an-option"], { encoding: "utf8" })
    assert.notEqual(result.status, 0, cli)
    assert.match(result.stderr, /usage:|Unknown option/i, cli)
  }
  symlinkSync(resolve("tests"), join(tmp, "tests"), "dir")
  const guard = spawnSync(process.execPath, [join(tmp, "tests", "check-coverage.js"), join(tmp, "absent.json")], { encoding: "utf8" })
  assert.notEqual(guard.status, 0)
  assert.match(guard.stderr, /ENOENT/)
  for (const script of ["evidence.js", "evidence"]) {
    const fallback = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { isMain } from "./runner/is-main.js"
      if (!isMain({ url: new URL("./runner/evidence.js", import.meta.url).href })) process.exit(1)
    `, join(tmp, "alias", script)])
    assert.equal(fallback.status, 0, script + ": " + fallback.stderr.toString())
  }
  const { dir } = checkout(t)("none")
  const run = path => spawnSync(process.execPath, [join(tmp, "alias", "evidence.js"), "verify", path], { encoding: "utf8" })
  const missing = run(join(tmp, "absent"))
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /ENOENT/)
  const valid = run(dir)
  assert.equal(valid.status, 0, valid.stderr)
  assert.equal(JSON.parse(valid.stdout).integrity, "verified")
})

test("coverage capture runs the plan and refuses nested output, changed inputs and generator drift", t => {
  const { dir, root, run, tool, put } = checkout(t, [
    { id: "import", fixture: true }, { id: "exchange", category: "interop" },
  ])("none")
  cpSync("generators", join(root, "generators"), { recursive: true })
  const { index } = verify(dir)
  const plan = coveragePlan([
    { id: "sample", fixture: false, interop: false }, { id: "import", fixture: true, interop: false },
    { id: "exchange", fixture: false, interop: true },
  ])
  // Match exact CLI arguments and supply raw reports without starting native adapters.
  const cases = plan.map(({ run, ids }) => {
    const versions = run.adapters.map(name => index.builds[name].version)
    const results = ids.map((id, i) => ({ id, adapters: run.adapters, versions, status: "passed",
      reproduce: "example", ...(run.profile && { seed: 42 + i }) }))
    put(run.file, JSON.stringify({ format: 1, results, summary: { passed: ids.length } }))
    return `"${run.command.slice(1).join(" ")}") cat ${run.file} ;;`
  })
  const respond = `case "$*" in\n${cases.join("\n")}\n*) exit 2 ;;\nesac`
  tool("automerge-eval", respond)
  const capture = out => run(["runner/swift-coverage.js", "capture", dir, out])
  const out = join(root, "coverage")
  const result = capture(out)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(verifyCoverage(dir, out).reports.length, 64)
  cpSync(dir, join(root, "upgrade"), { recursive: true })
  const { markdown } = readiness(root)
  assert(markdown.includes("| Coverage (all builds and pairs) |"))
  assert.match(markdown, /## Coverage[\s\S]*coverage\/run_swift-fork.json/)
  function reject(path, reason) {
    const result = capture(path)
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, reason)
    assert(!existsSync(join(path, "index.json")))
  }
  reject(join(dir, "nested"), /outside the bundle/)
  // Use the real case alias on default macOS volumes, a symlink elsewhere.
  const alias = join(root, "OUT-NONE")
  if (!existsSync(alias)) symlinkSync(dir, alias, "dir")
  reject(join(alias, "aliased"), /outside the bundle/)
  assert(!existsSync(join(dir, "aliased")))
  // The immediate parent is not the bundle, and its lexical ancestors are outside it.
  const child = join(dir, "child"), link = join(root, "linked-child")
  mkdirSync(child)
  symlinkSync(child, link, "dir")
  reject(join(link, "coverage"), /outside the bundle/)
  assert(!existsSync(join(child, "coverage")))
  tool("automerge-eval", `echo changed > adapters/javascript/main.js\n${respond}`)
  reject(join(root, "drift"), /live adapter files differ/)
  put("adapters/javascript/main.js", "adapter")
  tool("automerge-eval", respond)
  put("generators/random.js", `export function generate(seed, { profile, disjoint }) {
    return { id: (disjoint ? "disjoint-" : "") + profile + "-" + seed, source: "different version" }
  }`)
  reject(join(root, "version"), /generator changed/)
})

test("native capture preserves probe outcomes and refuses nested output, input drift and changed fixtures", t => {
  const { dir, root, run, put } = checkout(t)("none", `
    test "$*" = --probe
    if [ -f hang ]; then exec sleep 2; fi
    if [ -f error ]; then echo diagnostic >&2; exit 9; fi
    if [ -f drift ]; then echo changed > adapters/javascript/main.js; fi
    echo '${JSON.stringify(probe())}'`)
  const fixture = "fixtures/conflict-reload.json"
  for (const path of ["adapters/swift/Sources/Probes.swift", fixture, "fixtures/historical-conflict.json"])
    cpSync(path, join(root, path))
  const capture = (out, options = []) => run([...options, "runner/swift-native.js", "capture", dir, out])
  const out = join(root, "native")
  const result = capture(out)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).checks["historical-conflict"], "failed")
  assert.equal(verifyNative(dir, out)["swift-fork"].status, "unavailable")
  assert.equal(capture(out).status, 2)
  function reject(path, reason) {
    const result = capture(path)
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, reason)
    assert(!existsSync(join(path, "swift.json")))
  }
  reject(join(dir, "nested"), /outside the bundle/)
  const binary = join(root, "adapters/swift/.build/debug/automerge-eval-swift")
  chmodSync(binary, 0o644)
  reject(join(root, "launch"), /EACCES/)
  chmodSync(binary, 0o755)
  // Shorten only the real probe subprocess timeout, not the checkout checks.
  put("timer.cjs", `const child = require("node:child_process"), spawn = child.spawnSync
    child.spawnSync = (exe, args, opts) => {
      if (args[0] === "--probe" && opts.timeout === 30000) opts = { ...opts, timeout: 50 }
      return spawn(exe, args, opts)
    }
    require("node:module").syncBuiltinESMExports()`)
  put("hang", "")
  const timed = join(root, "timeout")
  const timeout = capture(timed, ["--require", "./timer.cjs"])
  assert.equal(timeout.status, 2)
  assert.match(timeout.stderr, /ETIMEDOUT/)
  assert(!existsSync(join(timed, "swift.json")))
  rmSync(join(root, "hang"))
  put("error", "")
  const failed = join(root, "failed")
  assert.equal(capture(failed).status, 2)
  const { swift } = verifyNative(dir, failed)
  assert.equal(swift.probe.exitCode, 9)
  assert(swift.checks.every(c => c.status === "not-run"))
  rmSync(join(root, "error"))
  put("drift", "")
  reject(join(root, "changed"), /live adapter files differ/)
  put("adapters/javascript/main.js", "adapter")
  put(fixture, "{}")
  reject(join(root, "wrong-input"), /unexpected probe input/)
})

test("attribution capture runs both filtered upgrades, preserves strict exits and rejects drift", t => {
  const { dir, root, run, tool } = checkout(t, [{ id: "other" }])("none")
  const { index, report } = verify(dir)
  const cases = report.peers.map(candidate => {
    const args = [...index.upgrade.command.slice(1)]
    args[args.indexOf("--candidate") + 1] = candidate.name
    const ref = structuredClone(report)
    ref.candidate = candidate
    Object.assign(ref.results[0].after, { adapters: [candidate.name], versions: [candidate.version] })
    return `"${args.join(" ")}") echo '${JSON.stringify(ref)}'; exit 1 ;;`
  })
  const respond = `case "$*" in\n${cases.join("\n")}\n*) exit 2 ;;\nesac`
  tool("automerge-eval", respond)
  const capture = out => run(["runner/swift-attribution.js", "capture", dir, out])
  const out = join(root, "attribution")
  const result = capture(out)
  assert.equal(result.status, 0, result.stderr)
  const { index: saved } = verifyAttribution(dir, out)
  assert.deepEqual(saved.runs.map(r => [r.candidate, r.exitCode]), [["rust", 1], ["javascript", 1]])
  cpSync(dir, join(root, "upgrade"), { recursive: true })
  assert.match(readiness(root).markdown, /reference exits: rust 1, javascript 1/)
  assert.equal(capture(join(dir, "nested")).status, 2)
  tool("automerge-eval", `echo changed > adapters/javascript/main.js\n${respond}`)
  const drift = join(root, "drift")
  const err = capture(drift)
  assert.equal(err.status, 2)
  assert.match(err.stderr, /live adapter files differ/)
  assert(!existsSync(join(drift, "index.json")))
})

test("migration capture rebuilds the relay, keeps unsupported evidence and detects a changed relay", t => {
  const { dir, root, run, tool, put } = checkout(t)("none")
  const relay = "adapters/rust/versions/0.12.0"
  const binary = `${relay}/target/debug/automerge-eval-rust`
  for (const path of [`${relay}/Cargo.lock`, `${relay}/Cargo.toml`, "migrations/offline-votes.json"])
    cpSync(path, join(root, path))
  put(binary, "stale")
  const args = "--manifest generated/head/automerge-swift/Evals/.build/versions.json swift rust-0.12.0 swift-fork"
  const result = { id: "offline-votes", adapters: ["swift", "rust-0.12.0", "swift-fork"],
    versions: ["0.7.2", "0.12.0", verify(dir).index.builds["swift-fork"].version], observations: {},
    status: "unsupported", reason: "binary@1", reproduce: `npm run migration -- ${args}` }
  const raw = { format: 1, results: [result], summary: { unsupported: 1 } }
  const respond = `test "$*" = "runner/migration.js ${args}"
    echo '${JSON.stringify(raw)}'
    exit 1`
  tool("node", respond)
  const capture = out => run(["runner/swift-migration.js", "capture", dir, out])
  const out = join(root, "migration")
  tool("rustc", "echo other")
  assert.match(capture(join(root, "wrong-rustc")).stderr, /wrong live rustc version/)
  tool("rustc", "echo rustc")
  // The fake checkout's default Cargo reports the 0.13.0 path, not the relay.
  assert.match(capture(join(root, "redirected")).stderr, /Cargo executable/)
  tool("cargo", `case " $* " in *" --locked "*) ;; *) exit 3 ;; esac
    printf fresh > '${binary}'
    echo '{"reason":"compiler-artifact","target":{"name":"automerge-eval-rust","kind":["bin"]},"executable":"'"$PWD"'/${binary}"}'`)
  const captured = capture(out)
  assert.equal(captured.status, 0, captured.stderr)
  const { index, report } = verifyMigration(dir, out)
  assert.equal(index.exitCode, 1)
  assert.deepEqual(report, raw)
  cpSync(dir, join(root, "upgrade"), { recursive: true })
  assert.match(readiness(root).markdown, /## Offline ballot migration[\s\S]*unsupported.*exit 1[\s\S]*binary@1/)
  assert.equal(capture(join(dir, "nested")).status, 2)
  tool("node", `echo changed > ${binary}\n${respond}`)
  const drift = join(root, "drift")
  assert.match(capture(drift).stderr, /relay executable changed/)
  assert(!existsSync(join(drift, "index.json")))
})
