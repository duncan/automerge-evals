import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deriveBuilds } from "../runner/readiness-builds.js"

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8")
export const revision = "4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6"
export const version = "0.13.0+4ec9e56cbc95"
export const registry = "registry+https://github.com/rust-lang/crates.io-index"
export const checksum = "0eab32cbc40d4ad5089441ef647c75371188394bd647aef65f0f3459f695e101"

// Minimal Swift lockfiles. The pinned inputs come from this repo, not SwiftPM's cache.
export function lock(version, source, checksum) {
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

export function inputs() {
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

// Synthetic evidence assembled without Swift, Git or an executable adapter.
export function bundle(t) {
  const dir = mkdtempSync(join(tmpdir(), "evidence-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = { ...inputs(), "package-lock.json": "{}" }
  const evalsRevision = "a".repeat(40), id = "a-case"
  const builds = deriveBuilds(files, evalsRevision)
  const identity = name => ({ name, version: builds[name].version, revision: builds[name].revision })
  const side = name => ({ id, status: "passed", reproduce: "example", adapters: [name], versions: [builds[name].version] })
  const row = { id, suite: "scenario", before: side("swift"), after: side("swift-fork"),
    from: "passed", to: "passed", transition: "still-passing" }
  const report = { format: 1, baseline: identity("swift"), candidate: identity("swift-fork"),
    peers: [identity("rust"), identity("javascript")], summary: { "still-passing": 1 }, exitCode: 0, results: [row] }
  const command = ["./automerge-eval", "upgrade", "--manifest", "generated/head/automerge-swift/Evals/.build/versions.json",
    "--baseline", "swift", "--candidate", "swift-fork", "--peer", "rust", "--peer", "javascript", "--id", id, "--json"]
  const index = { format: "swift-evidence/v1", evalsRevision, builds, upgrade: { id, command, exitCode: 0 },
    environment: { platform: "darwin", arch: "arm64", node: "22", swift: "6", rustc: "1", forkRustc: "1" },
    binaryDigests: Object.fromEntries([...Object.keys(builds), "wasm"].map(name => [name, "a".repeat(64)])) }
  const catalog = [{ id, fixture: false, interop: false }, { id: "other", fixture: true, interop: false }]
  function save() {
    files["catalog.json"] = JSON.stringify(catalog)
    files["upgrade.json"] = JSON.stringify(report)
    index.sha256 = {}
    for (const [file, text] of Object.entries(files)) {
      writeFileSync(join(dir, file), text)
      index.sha256[file] = createHash("sha256").update(text).digest("hex")
    }
    writeFileSync(join(dir, "index.json"), JSON.stringify(index))
  }
  save()
  return { dir, index, report, row, catalog, save }
}

export function probe() {
  const both = { current: [456, 789], atConflict: [456, 789] }
  const resolved = { current: [7], atConflict: [456, 789] }
  return {
    rawDate: { inputMs: -905182979877, returnedMs: -905182979876 },
    objectAfterMerge: { before: "first", after: "second", equal: false, originalHandleText: "💡" },
    loadedTextEncoding: "unicodeScalar", equalAssignments: { heads: 2, values: [7] },
    unicodeMarkNames: { direct: [{ name: "e\u0301", scalars: [101, 769], value: "Int(2)" }],
      textPatches: [{ splice: "x", marks: [] }, { mark: [] }] },
    "conflict-reload": { changes: both, document: both },
    "historical-conflict": { changes: resolved, document: { ...resolved, atConflict: [789] } },
  }
}
