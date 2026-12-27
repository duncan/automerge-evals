import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

// Run the real staging logic without downloading or compiling upstream. Stand-ins
// supply only the checkout metadata, compiler status and files the builder reads.
test("head builds are independent and only matching successful stages make a manifest", (t) => {
  const root = mkdtempSync(join(tmpdir(), "eval-head-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const file of ["versions.json", "adapters/build-head.js", "adapters/javascript/main.js",
    "adapters/rust/Cargo.toml", "adapters/rust/src", "adapters/rust/tests"]) {
    cpSync(file, join(root, file), { recursive: true })
  }
  writeFileSync(join(root, "package.json"), '{"type":"module"}')
  const head = join(root, "generated/head")
  const upstream = join(head, "automerge")
  mkdirSync(join(upstream, "rust/automerge"), { recursive: true })
  mkdirSync(join(upstream, "javascript"))
  writeFileSync(join(upstream, "rust/automerge/Cargo.toml"), 'version = "0.14.0"')
  writeFileSync(join(upstream, "javascript/package.json"), '{"version":"3.7.0"}')
  const sha = "a".repeat(40)
  const tool = (name, body) => writeFileSync(join(root, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 })
  const checkout = revision => tool("git", `if [ "$1" = rev-parse ]; then echo ${revision}; fi`)
  checkout(sha)
  tool("wasm-bindgen", "echo wasm-bindgen 1")
  tool("cargo", `if [ "$1" = build ]; then exit "$RUST_EXIT"; fi
    echo '{"packages":[{"name":"wasm-bindgen","version":"1"}]}'`)
  tool("npm", `mkdir -p dist; exit "$JS_EXIT"`)
  function run(stage, fail) {
    const result = spawnSync(process.execPath, ["adapters/build-head.js", sha, ...(stage ? [stage] : [])], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATH: root + delimiter + process.env.PATH,
        RUST_EXIT: fail === "rust" ? "1" : "0", JS_EXIT: fail === "javascript" ? "1" : "0" },
    })
    assert.equal(result.status, fail ? 1 : 0, result.stderr)
    return result
  }
  const has = (file) => existsSync(join(head, file))
  const combined = () => JSON.parse(readFileSync(join(head, "versions.json"), "utf8"))
  run() // existing one-shot invocation
  const full = combined()
  assert.equal(full.builds["rust-head"].revision, sha)
  assert.equal(full.builds["javascript-head"].revision, sha)
  assert.equal(run("prepare").stdout.trim(), sha)
  assert.ok(!has("versions.json") && !has("rust.json") && !has("javascript.json"))
  // A checkout change after prepare must not produce a build receipt.
  checkout("b".repeat(40))
  assert.match(run("rust", "drift").stderr, /upstream checkout changed between stages/)
  assert.ok(!has("rust.json") && !has("versions.json"))
  checkout(sha)
  run("rust", "rust")
  run("javascript")
  assert.ok(has("javascript.json") && !has("rust.json"))
  run("rust")
  run("manifest")
  assert.deepEqual(combined(), full)
  run("javascript", "javascript")
  assert.ok(has("rust.json") && !has("javascript.json") && !has("versions.json"))
  assert.ok(has("rust/tests/incremental_patch_log.rs"))
  assert.match(run("manifest", "missing").stderr, /ENOENT.*javascript.json/)
  writeFileSync(join(head, "javascript.json"), JSON.stringify({ family: "javascript", revision: "other" }))
  assert.match(run("manifest", "mixed").stderr, /mismatched head build/)
  assert.ok(!has("versions.json"))
})
