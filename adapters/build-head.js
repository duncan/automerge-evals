// Build the Rust and JavaScript adapters from an unreleased Automerge revision into generated/head/.
// The optional argument is any branch, tag or full commit hash. The default is main.
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { delimiter } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const ref = process.argv[2] ?? "main"
const head = root + "generated/head/"
const source = head + "automerge/"
const toolchain = process.env.WASM_TOOLCHAIN ?? "nightly"
const { repository, adapters } = JSON.parse(readFileSync(root + "versions.json", "utf8"))
const env = { ...process.env, WASM_TOOLCHAIN: toolchain, PATH: head + "tools/bin" + delimiter + process.env.PATH }
const run = (cwd, exe, ...args) => execFileSync(exe, args, { cwd, env, stdio: "inherit" })
const text = (cwd, exe, ...args) => execFileSync(exe, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim()

// The nightly workflow runs one stage per step. The local command still runs all four.
const stage = process.argv[3] ?? "all"
if (!["all", "prepare", "rust", "javascript", "manifest"].includes(stage)) throw Error("unknown build stage")
// Never leave a previous combined manifest looking current after a failed stage.
rmSync(head + "versions.json", { force: true })
if (stage === "prepare" || stage === "all") {
  for (const file of ["rust.json", "javascript.json"]) rmSync(head + file, { force: true })
  if (!existsSync(source + ".git")) run(root, "git", "init", "--quiet", source)
  run(source, "git", "fetch", "--quiet", "--depth", "1", repository, ref)
  run(source, "git", "checkout", "--quiet", "--force", "--detach", "FETCH_HEAD")
  // Git ignores these, so they would survive a change of revision.
  rmSync(source + "rust/Cargo.lock", { force: true })
  rmSync(source + "javascript/dist", { recursive: true, force: true })
}
const revision = text(source, "git", "rev-parse", "HEAD")
// Semver build metadata, so that every report names the commit.
const stamp = (version) => version + "+" + revision.slice(0, 12)

if (stage === "prepare") {
  console.log(revision)
  process.exit(0)
}
if (stage !== "all" && ref !== revision) throw Error("upstream checkout changed between stages")

const build = (family, command, version) => ({
  family,
  command,
  package: adapters[family].package,
  version,
  revision,
  source: repository + "/tree/" + revision,
})

function buildRust() {
  // Rust: the pinned adapter with its Automerge dependency replaced.
  const rust = head + "rust/"
  const crate = source + "rust/automerge"
  const coreVersion = readFileSync(crate + "/Cargo.toml", "utf8").match(/^version = "(.+)"$/m)?.[1]
  if (!coreVersion) throw Error("no literal version in " + crate + "/Cargo.toml")
  const cargo = readFileSync(root + "adapters/rust/Cargo.toml", "utf8")
  const pinned = adapters.rust.version
  const headCargo = cargo
    .replace(`version = "${pinned}"`, `version = "${stamp(coreVersion)}"`)
    .replace(`automerge = "=${pinned}"`, `automerge = { path = "../automerge/rust/automerge" }`)
  if (headCargo.includes(pinned + '"')) throw Error("could not replace the pin in adapters/rust/Cargo.toml")
  rmSync(rust + "Cargo.lock", { force: true })
  mkdirSync(rust, { recursive: true })
  writeFileSync(rust + "Cargo.toml", headCargo)
  for (const dir of ["src", "tests"]) {
    rmSync(rust + dir, { recursive: true, force: true })
    cpSync(root + "adapters/rust/" + dir, rust + dir, { recursive: true })
  }
  run(rust, "cargo", "build")
  return build("rust", ["generated/head/rust/target/debug/automerge-eval-rust"], stamp(coreVersion))
}

function buildJavaScript() {
  // JavaScript: upstream's own package build. Its wasm-bindgen CLI must match the library.
  const bindgen = JSON.parse(
    text(source + "rust", "cargo", "+" + toolchain, "metadata", "--format-version", "1"),
  ).packages.find((p) => p.name === "wasm-bindgen").version
  let installed
  try {
    installed = text(head, "wasm-bindgen", "--version")
  } catch {}
  if (installed !== "wasm-bindgen " + bindgen)
    run(head, "cargo", "install", "wasm-bindgen-cli", "--version", bindgen, "--locked", "--root", head + "tools")
  run(source + "javascript", "npm", "install", "--ignore-scripts", "--no-audit", "--no-fund")
  run(source + "javascript", "npm", "run", "build")

  const javascript = head + "javascript/"
  const installedPackage = javascript + "node_modules/@automerge/automerge/"
  const manifest = JSON.parse(readFileSync(source + "javascript/package.json", "utf8"))
  rmSync(javascript, { recursive: true, force: true })
  mkdirSync(installedPackage, { recursive: true })
  cpSync(root + "adapters/javascript/main.js", javascript + "main.js")
  writeFileSync(javascript + "package.json", '{"private":true,"type":"module"}\n')
  cpSync(source + "javascript/dist", installedPackage + "dist", { recursive: true })
  manifest.version = stamp(manifest.version)
  writeFileSync(installedPackage + "package.json", JSON.stringify(manifest, null, 2) + "\n")
  return build("javascript", ["node", "generated/head/javascript/main.js"], manifest.version)
}

for (const [family, compile] of Object.entries({ rust: buildRust, javascript: buildJavaScript })) {
  if (stage !== "all" && stage !== family) continue
  const receipt = head + family + ".json"
  rmSync(receipt, { force: true })
  writeFileSync(receipt, JSON.stringify(compile()) + "\n")
}

if (stage === "manifest" || stage === "all") {
  const builds = {}
  for (const family of ["rust", "javascript"]) {
    const entry = JSON.parse(readFileSync(head + family + ".json", "utf8"))
    if (entry.family !== family || entry.revision !== revision) throw Error("mismatched head build: " + family)
    builds[family + "-head"] = entry
  }
  writeFileSync(
    head + "versions.json",
    JSON.stringify(
      {
        protocol: 2,
        repository,
        adapters: { rust: adapters.rust, javascript: adapters.javascript },
        builds,
      },
      null,
      2,
    ) + "\n",
  )
  console.log("Built Automerge at", revision)
}
