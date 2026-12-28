# Swift migration evidence

Did the ballot make it from `swift` through `rust-0.12.0` to `swift-fork` and back, including the offline edit, merge and final changes? This companion to a [strict upgrade bundle](swift-evidence.md) records that [three-build migration](running.md#three-build-migration) separately. Neither pair coverage nor a different migration route answers this question.

## Capture on macOS

First capture the upgrade bundle. Keep the same clean checkouts, installed adapters and fork manifest. Use a new sibling directory under `generated/` or outside the checkout:

```sh
node runner/swift-migration.js capture generated/upgrade generated/migration
```

Capture checks both manifest entries for the Rust relay and matches `rustc --version` against the parent bundle, then runs a locked Cargo build of `adapters/rust/versions/0.12.0`, even if the adapter already exists. Cargo can reuse its cache. A failed build or a different executable path (for example with `CARGO_BUILD_TARGET` set) stops capture. Capture checks the live parent evidence, scenario, lock and relay executable before and after this command from the repo root:

```sh
node runner/migration.js --manifest generated/head/automerge-swift/Evals/.build/versions.json swift rust-0.12.0 swift-fork
```

## Verify offline

Copy both directories. From a trusted evals checkout with root dependencies installed:

```sh
node runner/swift-migration.js verify generated/upgrade generated/migration
```

Both companion commands exit **0 for valid evidence**, including a non-pass, and **2 for invalid or incomplete evidence**. Look at `status` and `migrationExitCode`: the migration itself exits **0** for `passed`, **1** for `failed`, `unsupported` or `infrastructure-error`. Missing evidence isn't a result.

- `migration.json` is unmodified migration stdout. Its one row retains the ordered participants and versions, observations, diagnostics and reproduction command. Verification checks the row, summary and exit. It checks recorded checkpoints, including history, imported observations and the final ballot history assertion, or the prefix leading to a failure. The report doesn't include a wire transcript; verification can't replay the actual writes, changes batches or capability negotiation.
- `offline-votes.json` and `rust-0.12.0.Cargo.lock` are exact copies of the scenario and relay lock pinned for this format. Both archived parent manifests must identify the same pinned relay, including revision and executable path.
- `index.json` (`swift-migration/v1`) binds the exact parent index bytes (`indexSha256`) and evals revision to the scenario path, source and digest, relay identity, build command, lock and executable digests, migration command, exit and stdout digest (`sha256`). No index means capture didn't finish.

`verify(bundle, dir)` in `runner/swift-migration.js` returns `{ index, report }` without running commands or following paths in the archive. Keep a trusted build record: these indexes are unsigned. Offline checks can't rehash the absent executable, establish what code was linked or detect a coordinated rewrite.
