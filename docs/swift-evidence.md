# Swift upgrade evidence

The first input to the [readiness report](swift-readiness.md) is a directory you can inspect without running Swift. It records **one strict upgrade** from the released `swift` adapter to `swift-fork`, with `rust` and `javascript` as fixed peers. No policy exceptions. This isn't the overall readiness verdict.

## Capture on macOS

Use a clean checkout, Node 22+, Xcode and rustup with the fork's toolchain. Install and [build the pinned adapters](running.md#all-implementations), including `build:versions` for the fork's own comparison script. Use the same directory layout as [nightly](../.github/workflows/head.yml). For example, starting without a fork checkout:

```sh
rustup toolchain install 1.100.0 --profile minimal
git clone https://github.com/duncan/automerge-swift.git generated/head/automerge-swift
generated/head/automerge-swift/scripts/evals.sh .
npm run --silent evidence -- capture generated/upgrade
```

Use a **new directory** under `generated/` or outside the checkout, with an existing parent. For a single case:

```sh
npm run --silent evidence -- capture generated/counter --id list-increment-conflict
```

Before recording fingerprints, capture runs the locked Cargo and SwiftPM builds of the pinned adapters, even when executables already exist. Both may reuse their build caches. A failed build stops capture rather than using an older binary. Capture also checks Cargo’s reported executable path. If `CARGO_BUILD_TARGET` or Cargo’s `build.target` redirects the build, remove that override before capturing. Build diagnostics go to stderr. The fork still needs its own build step above; capture checks its manifest against the clean fork checkout.

Capture runs the existing `upgrade --json` command. It preserves the strict process exit: **0** clear, **1** blocked, **2** infrastructure error or all comparisons not run. A valid blocked or infrastructure report is still evidence. Capture or validation errors also exit 2. A directory without `index.json` isn't a finished bundle.

## Verify offline

Copy the whole directory. From a trusted evals checkout with root dependencies installed, run:

```sh
npm run --silent evidence -- verify generated/upgrade
# When reviewing evidence for a specific evals revision:
npm run --silent evidence -- verify generated/upgrade --evals-revision "$(git rev-parse HEAD)"
```

Verification reads files only. It doesn't need the original build paths, Swift, Cargo, the fork or a network connection. **Exit 0 here means the evidence is internally consistent**, even when `strictExitCode` is 1 or 2. Exit 2 means verification failed. Don't gate an upgrade on the verification exit code.

## What the index establishes

- `index.json` (`swift-evidence/v1`) records the evals commit, platform and tools observed at capture, four build identities, adapter revisions, core pins, exact command, ID filter (`null` for the full catalog), exit code and SHA-256 digests. `binaryDigests` fingerprints the three native adapter executables, JavaScript adapter source and installed Node Wasm module. Capture checks the clean checkouts and compares inputs before and after the run.
- `upgrade.json` is the unmodified command output. Verification checks the selected scenario, fixture, self and directional peer rows against `catalog.json`, the roster derived from `list --json`. It checks participants, versions, duplicate comparisons, transitions, summary and strict verdict. A selected case isn't full coverage.
- `versions.json`, `fork-manifest.json`, `Package.resolved`, the Cargo locks and the npm locks preserve the declared dependencies. The verifier derives the identities again from those inputs. The fork manifest contains the original absolute adapter path; inspect it before sharing. Verification never executes archived commands.

The index is not signed. Keep it with a trusted build record: digests detect changed files relative to the index, not a coordinated rewrite. Binaries aren't bundled; offline verification cannot rehash them or prove which code was linked. The JavaScript core version is a manifest declaration, not a measurement of the Wasm binary. Cargo parsing is restricted to the generated v4 layout used here. Registry checksums and resolved Git pins are distinct; dirty worktrees and local patch overlays aren't supported. No generated schedules, migrations, native probes or attribution reports are included in this first bundle.

For raw behavior, fixture, interop and generated results, [capture Swift coverage](swift-coverage.md) alongside this bundle. To compare fork failures with pinned Rust and JavaScript, [capture attribution](swift-attribution.md). For the separate offline ballot journey, [capture migration evidence](swift-migration.md). For direct API observations and fixture invariants, [capture native Swift evidence](swift-native.md).

Companion reports identify this bundle by the SHA-256 of the original `index.json` bytes. Preserve the file verbatim. Live collection requires the same platform, architecture, Node version, clean checkouts, adapter fingerprints and input files; copying a bundle elsewhere for offline verification does not.
