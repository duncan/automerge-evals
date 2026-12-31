// The ballot and checkpoint companions use the same pinned historical Rust build.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { evidenceContext, rustBuildCommand } from "./evidence.js"

export const relay = "rust-0.12.0"
const revision = "1755d0dbd9a467cb849cf08a5c86e207835f5533"
export const rust = "adapters/rust/versions/0.12.0"
export const executable = rust + "/target/debug/automerge-eval-rust"
export const buildCommand = rustBuildCommand(rust)
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
export const parse = bytes => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))

export function read(dir, name) {
  const path = join(dir, name)
  assert(lstatSync(path).isFile(), `not a regular file: ${name}`)
  return readFileSync(path)
}

export function context(bundle, live = false) {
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

export function checkLock(lock) {
  assert.equal(sha256(lock), "4b1183485da9ec023378ded7ea6ca33efdd8c665763153b7b1db68c8705af785", "wrong relay lock")
}

export function relayBuild(adapterRevision, lock, binarySha256) {
  checkLock(lock)
  assert.match(binarySha256, /^[a-f0-9]{64}$/, "invalid relay executable digest")
  return { name: relay, version: "0.12.0", revision, adapterRevision,
    buildCommand, executable, binarySha256, lockSha256: sha256(lock) }
}
