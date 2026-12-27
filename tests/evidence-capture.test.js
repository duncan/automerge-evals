import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import test from "node:test"
import { verify } from "../runner/evidence.js"
import { inputs, revision } from "./readiness-inputs.js"

// Exercise the actual CLI on both CI platforms without a Swift installation.
// Seed stale executables. Only successful locked builds replace them.
function checkout(t) {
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
  else echo ${"a".repeat(40)}; fi`)
  tool("rustc", "echo rustc")
  for (const [exe, flag, output] of [["swift", "--disable-automatic-resolution", swift], ["cargo", "--locked", rust]]) {
    tool(exe, `if [ "$1" = build ]; then
      case " $* " in *" ${flag} "*) ;; *) exit 3 ;; esac
      if [ "$FAULT" = ${exe} ]; then echo 'compile failed' >&2; exit 1; fi
      printf fresh > '${output}'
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
  tool("automerge-eval", `if [ "$1" = list ]; then echo '[{"id":"sample"}]'; exit 0; fi
    if [ "$FAULT" = drift ]; then echo changed > '${swift}'; fi
    echo '${JSON.stringify(report)}'
    exit 1`)
  return fault => {
    const dir = join(root, "out-" + fault)
    const result = spawnSync(process.execPath, ["runner/evidence.js", "capture", dir], {
      cwd: root, encoding: "utf8", env: { ...process.env, PATH: root + delimiter + process.env.PATH, FAULT: fault },
    })
    return { ...result, dir }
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
    ["dirty", /dirty checkout/], ["swiftpm", /wrong SwiftPM checkout/], ["drift", /build inputs changed/]]) {
    const { status, stderr, dir } = run(fault)
    assert.equal(status, 2, fault)
    assert.match(stderr, reason)
    assert(!existsSync(join(dir, "index.json")))
  }
})
