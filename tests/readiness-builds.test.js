import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { deriveBuilds } from "../runner/readiness-builds.js"

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8")
const evalsRevision = "a".repeat(40)
const revision = "4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6"
const version = "0.13.0+4ec9e56cbc95"
const registry = "registry+https://github.com/rust-lang/crates.io-index"
const checksum = "0eab32cbc40d4ad5089441ef647c75371188394bd647aef65f0f3459f695e101"

// Minimal Swift lockfiles. The pinned inputs come from this repo, not SwiftPM's cache.
function lock(version, source, checksum) {
  return `version = 4

[[package]]
name = "automerge"
version = "${version}"
source = "${source}"${checksum ? `\nchecksum = "${checksum}"` : ""}

[[package]]
name = "uniffi_automerge"
version = "0.1.0"
dependencies = [
 "automerge",
]
`
}

function inputs() {
  const pins = read("versions.json")
  const manifest = JSON.parse(pins)
  manifest.builds["swift-fork"] = {
    family: "swift", command: ["/checkout/Evals/.build/debug/automerge-eval-swift", version],
    package: "duncan/automerge-swift", version, revision, platforms: ["darwin"],
  }
  return {
    "versions.json": pins,
    "fork-manifest.json": JSON.stringify(manifest),
    "Package.resolved": read("adapters/swift/Package.resolved"),
    "swift.Cargo.lock": lock("0.7.2", registry, "b".repeat(64)),
    "fork.Cargo.lock": lock("0.13.0", registry, checksum),
    "rust.Cargo.lock": read("adapters/rust/Cargo.lock"),
    "javascript.package-lock.json": read("adapters/javascript/package-lock.json"),
  }
}

test("four build identities distinguish adapter revisions, Cargo pins and the declared JS core", () => {
  const files = Object.freeze(inputs())
  const builds = deriveBuilds(files, evalsRevision)
  const { swift, rust, javascript } = JSON.parse(files["versions.json"]).adapters
  const { packages } = JSON.parse(files["javascript.package-lock.json"])
  const core = { version: "0.13.0", source: registry, checksum }
  assert.deepEqual(builds, {
    swift: {
      name: "swift", version: swift.version, revision: swift.revision, adapterRevision: evalsRevision,
      core: { version: "0.7.2", source: registry, checksum: "b".repeat(64) },
    },
    "swift-fork": { name: "swift-fork", version, revision, adapterRevision: revision, core },
    rust: { name: "rust", version: rust.version, revision: rust.revision, adapterRevision: evalsRevision, core },
    javascript: {
      name: "javascript", version: javascript.version, revision: javascript.revision, adapterRevision: evalsRevision,
      core: {
        source: javascript.rustCore, version: "0.13.0",
        npm: { package: javascript.package, version: javascript.version, integrity: packages["node_modules/@automerge/automerge"].integrity },
      },
    },
  })
})

test("git core revision comes from the resolved lock source, not Swift or the adapter", () => {
  const files = inputs()
  const commit = "c".repeat(40)
  const source = `git+https://github.com/automerge/automerge?rev=${commit}#${commit}`
  files["fork.Cargo.lock"] = lock("0.13.0", source)
  assert.deepEqual(deriveBuilds(files, evalsRevision)["swift-fork"].core, { version: "0.13.0", source, revision: commit })
  for (const bad of [source.slice(0, -1), source.replace(commit, revision), source.split("#")[0], "path+file:///local"]) {
    files["fork.Cargo.lock"] = lock("0.13.0", bad)
    assert.throws(() => deriveBuilds(files, evalsRevision), /full git pin/)
  }
})

test("pinned entries, even unused older builds, must be preserved", () => {
  for (const change of [
    (m) => { m.adapters.rust.command = ["other"] },
    (m) => { delete m.builds["rust-0.12.0"] },
    (m) => { m.builds.extra = m.builds["swift-fork"] },
  ]) {
    const files = inputs()
    const manifest = JSON.parse(files["fork-manifest.json"])
    change(manifest)
    files["fork-manifest.json"] = JSON.stringify(manifest)
    assert.throws(() => deriveBuilds(files, evalsRevision), /changed pinned entries/)
  }
})

test("reject incomplete revisions, dirty fork, mismatched command and lock pins", () => {
  assert.throws(() => deriveBuilds(inputs(), "abc123"), /evals revision/)
  for (const [file, from, to] of [
    ["fork-manifest.json", revision, revision.slice(0, 12)],
    ["fork-manifest.json", version, version + ".modified"],
    ["fork-manifest.json", version, "0.13.0+000000000000"],
    ["fork-manifest.json", "debug/automerge-eval-swift", "debug/other"],
    ["Package.resolved", "aa45d17a", "bb45d17a"],
    ["swift.Cargo.lock", "0.7.2", "0.7.3"],
    ["fork.Cargo.lock", "0.13.0", "0.13.1"],
    ["rust.Cargo.lock", "0.13.0", "0.13.1"],
    ["javascript.package-lock.json", "3.6.0", "3.5.0"],
    ["javascript.package-lock.json", "sha512-", "sha1-"],
  ]) {
    const files = inputs()
    files[file] = files[file].replaceAll(from, to)
    assert.throws(() => deriveBuilds(files, evalsRevision), file + ": " + from)
  }
})

test("ambiguous, missing, malformed or conflicting Cargo evidence fails closed", () => {
  const files = inputs()
  const text = files["fork.Cargo.lock"]
  for (const bad of [
    text + '\n[[package]]\nname = "automerge"\nversion = "0.12.0"\n',
    text.replace(' "automerge",', ' "other",'),
    text.replace(checksum, "0".repeat(64)),
    text.replace(checksum, "abc"),
    text.replace("checksum", 'checksum = "abc"\nchecksum'),
    lock("0.13.0", registry),
    lock("0.13.0", "registry+https://other.invalid", checksum),
  ]) {
    files["fork.Cargo.lock"] = bad
    assert.throws(() => deriveBuilds(files, evalsRevision), /fork.Cargo.lock|conflicting automerge/)
  }
})
