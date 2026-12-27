import assert from "node:assert/strict"

const fullRevision = /^[0-9a-f]{40}$/
const release = /^\d+\.\d+\.\d+$/
const registry = "registry+https://github.com/rust-lang/crates.io-index"

// Only the generated Cargo v4 layout in these checkouts. Consume whole records:
// don't pick the first match, or borrow a source/checksum from another package.
function cargoCore(files, file, root) {
  const text = files[file]
  assert(typeof text === "string", "expected text for " + file)
  const [header, ...blocks] = text.trimEnd().split("\n\n[[package]]\n")
  assert.match(header, /^(?:#[^\n]*\n)*version = 4$/, file + ": expected Cargo.lock v4")
  const packages = blocks.map((block) => {
    const [fields, dependencies, ...extra] = block.split("\ndependencies = [\n")
    assert(!extra.length, file + ": duplicate dependencies")
    if (dependencies !== undefined) assert.match(dependencies, /^(?: "[^"\\\n]+",\n)+\]$/, file + ": invalid dependencies")
    const pkg = {}
    for (const line of fields.split("\n")) {
      const field = /^(name|version|source|checksum) = "([^"\\]+)"$/.exec(line)
      assert(field && !Object.hasOwn(pkg, field[1]), file + ": unexpected field " + line)
      pkg[field[1]] = field[2]
    }
    assert(pkg.name && pkg.version, file + ": incomplete package")
    return { ...pkg, dependencies: dependencies?.split("\n") }
  })
  function unique(name) {
    const matches = packages.filter((pkg) => pkg.name === name)
    assert.equal(matches.length, 1, file + ": expected one " + name)
    return matches[0]
  }
  const adapter = unique(root)
  assert(!adapter.source && adapter.dependencies?.includes(' "automerge",'), file + ": missing direct automerge dependency")
  const { version, source, checksum } = unique("automerge")
  assert.match(version, release, file + ": invalid automerge version")
  if (root === "automerge-eval-rust") assert.equal(adapter.version, version, file + ": adapter version mismatch")
  if (source === registry) {
    assert.match(checksum, /^[a-f0-9]{64}$/, file + ": invalid automerge checksum")
    return { source, version, checksum }
  }
  const git = /^git\+https:\/\/github\.com\/[\w.-]+\/automerge(?:\.git)?(?:\?rev=([0-9a-f]{40}))?#([0-9a-f]{40})$/.exec(source)
  assert(git && !checksum && (!git[1] || git[1] === git[2]), file + ": expected crates.io or full git pin")
  return { source, version, revision: git[2] }
}

function javascriptCore(lock, js) {
  const name = "@automerge/automerge"
  assert.equal(js.package, name)
  assert.equal(lock.lockfileVersion, 3)
  assert.equal(lock.packages[""].dependencies[name], js.version, "npm dependency mismatch")
  const pkg = lock.packages["node_modules/" + name]
  assert(!pkg.link && (pkg.name === undefined || pkg.name === name), "unexpected npm package")
  assert.equal(pkg.version, js.version, "npm version mismatch")
  assert.equal(pkg.resolved, `https://registry.npmjs.org/${name}/-/automerge-${js.version}.tgz`)
  assert.match(pkg.integrity, /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/, "invalid npm integrity")
  const source = js.rustCore
  const description = /^rust\/automerge (\d+\.\d+\.\d+) \(workspace path, wasm \+ utf16-indexing\)$/.exec(source)
  assert(typeof source === "string" && description, "missing or unfamiliar javascript rustCore declaration")
  return { source, version: description[1], npm: { package: name, version: pkg.version, integrity: pkg.integrity } }
}

// These are lockfile pins and manifest declarations, not evidence about linked code.
export function deriveBuilds(files, evalsRevision) {
  assert.match(evalsRevision, fullRevision, "expected full evals revision")
  function json(file) {
    assert(typeof files[file] === "string", "expected text for " + file)
    return JSON.parse(files[file])
  }
  const pinned = json("versions.json")
  const manifest = json("fork-manifest.json")
  assert.equal(pinned.protocol, 2)
  assert.equal(pinned.repository, "https://github.com/automerge/automerge")
  assert.deepEqual(Object.keys(pinned.adapters).sort(), ["javascript", "rust", "swift"])
  assert.deepEqual(Object.keys(pinned.builds).sort(), ["javascript-3.5.0", "rust-0.12.0"])
  const fork = manifest.builds["swift-fork"]
  const expected = { ...pinned, builds: { ...pinned.builds, "swift-fork": fork } }
  assert.deepEqual(manifest, expected, "fork manifest changed pinned entries")
  const { swift, rust, javascript } = pinned.adapters
  for (const [name, pin] of Object.entries(pinned.adapters)) {
    assert.match(pin.revision, fullRevision, name + ": expected full revision")
    assert.match(pin.version, release, name + ": expected release version")
  }

  const resolved = json("Package.resolved")
  assert.equal(swift.package, "automerge/automerge-swift")
  assert.equal(swift.source, `https://github.com/${swift.package}`)
  assert.equal(resolved.version, 3)
  assert.deepEqual(resolved.pins, [{
    identity: "automerge-swift", kind: "remoteSourceControl", location: swift.source + ".git",
    state: { revision: swift.revision, version: swift.version },
  }], "Package.resolved disagrees with swift pin")
  const swiftCore = cargoCore(files, "swift.Cargo.lock", "uniffi_automerge")
  assert.equal(swiftCore.version, swift.rustCore, "swift core version mismatch")
  const rustCore = cargoCore(files, "rust.Cargo.lock", "automerge-eval-rust")
  assert.equal(rust.package, "automerge")
  assert.equal(rust.source, `https://crates.io/crates/automerge/${rust.version}`)
  assert.equal(rustCore.source, registry)
  assert.equal(rustCore.version, rust.version, "rust core version mismatch")

  const forkCore = cargoCore(files, "fork.Cargo.lock", "uniffi_automerge")
  const checksums = new Map()
  for (const core of [swiftCore, rustCore, forkCore]) {
    if (core.source !== registry) continue
    if (checksums.has(core.version)) assert.equal(core.checksum, checksums.get(core.version), "conflicting automerge checksums")
    checksums.set(core.version, core.checksum)
  }

  // scripts/evals.sh encodes both the locked crate and the clean checkout in the version.
  assert.match(fork.revision, fullRevision, "expected full swift-fork revision")
  const version = forkCore.version + "+" + fork.revision.slice(0, 12)
  const executable = fork.command[0]
  assert.match(executable, /^\/.*\/Evals\/\.build\/debug\/automerge-eval-swift$/, "unexpected swift-fork executable")
  assert.deepEqual(fork, {
    family: "swift", command: [executable, version], package: "duncan/automerge-swift",
    version, revision: fork.revision, platforms: ["darwin"],
  }, "modified or inconsistent swift-fork build")

  function build(name, { version, revision }, core, adapterRevision = evalsRevision) {
    return { name, version, revision, adapterRevision, core }
  }
  return {
    swift: build("swift", swift, swiftCore),
    "swift-fork": build("swift-fork", fork, forkCore, fork.revision),
    rust: build("rust", rust, rustCore),
    javascript: build("javascript", javascript, javascriptCore(json("javascript.package-lock.json"), javascript)),
  }
}
