# Contributing

Start with [setup](README.md#try-it). A useful change can be a single minimized scenario, a well-documented discrepancy, a model property or an adapter for an existing implementation.

* Follow [writing evaluations](docs/writing-evals.md) and [implementing an adapter](docs/implementing-an-adapter.md). Give every port a stable upstream revision and test or issue reference. Preserve licenses and notices, including the Automerge contributors' [MIT notice](NOTICE) for adapted regressions. Do not copy data with unclear redistribution terms.
* Keep the runner independent of Automerge internals. Put API conversions in adapters. Include a negative test when changing comparisons. Update the schema and protocol together, versioning incompatible changes.
* Run the [local checks](docs/running.md#all-implementations) and include results by status. For Rust changes also run `cargo fmt --manifest-path adapters/rust/Cargo.toml --check` and `cargo clippy --locked --manifest-path adapters/rust/Cargo.toml -- -D warnings`. Explain any new unsupported cases.

## Reference changes

1. Save a JSON report before changing dependencies. Keep old fixture files for the comparison. Verify release tags and published package provenance, including which Rust tree backs the JS distribution. Update versions.json, adapter declarations, package pins and lockfiles together. Never infer one release number from the other.
2. Reinstall and rebuild. Run scenarios, the matrix and old fixture imports. Compare reports with `./automerge-eval compare before.json after.json`. Investigate differences in values, objects, hidden candidates, heads or dependency edges even if tests pass.
3. Only for an intentional reference change, run `./automerge-eval fixtures generate --id ID` or omit the filter for the full Rust corpus. This overwrites selected files. Inspect the diff, explain observation changes and keep unrelated churn out. File hashes cover exact LF scenario bytes and compact JSON of the payload in stored key order. The fixture records both encodings and one pinned observation.
4. Run `./automerge-eval fixtures verify` and `./automerge-eval fixtures run --all`. Verification validates provenance, digests and pinned behavior. Import tests consume committed artifacts directly. Neither writes expected results. Review fixture updates as a focused change. Never regenerate to hide a failure.
5. On macOS, run `npm run results` and `npm run format-rules` to update the README table, the [known failures](docs/results.md#known-failures) and the [binary format results](docs/binary-format.md), and review their diffs. Keep the README's list of open findings current by hand. When a new release replaces a pin, move the old one to `builds` in versions.json. Remove any `null` entries for head that the release makes redundant.
