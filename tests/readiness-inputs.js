import { readFileSync } from "node:fs"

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
