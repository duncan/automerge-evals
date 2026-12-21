# Local validation · 2026-12-21

macOS arm64, Node 26.14.0, npm 11.21.3, rustc 1.91.1 for native Rust, Apple Swift 6.4.4 with the upstream 0.7.2 SwiftPM package. Locked npm installs in both directories and a locked debug Cargo build. The [Evaluate workflow](../.github/workflows/evaluate.yml) uses ten seeds per schedule on Ubuntu and macOS.

| Check | Passed | Unsupported | Failed or infrastructure errors |
| --- | ---: | ---: | ---: |
| Runner tests, including wrong responses | 17 | 0 | 0 |
| Scenario validation | 49 | 0 | 0 |
| Rust behavioral | 40 | 0 | 0 |
| JavaScript behavioral | 38 | 2 | 0 |
| Swift behavioral | 28 | 12 | 0 |
| Nine interop scenarios × nine ordered pairs | 76 | 5 | 0 |
| Pinned Rust fixture verification | 4 | 0 | 0 |
| Fixture imports on all three adapters | 9 | 3 | 0 |
| Shared scalar keys, seeds 42–141 × nine pairs | 400 | 500 | 0 |
| Disjoint scalar keys, seeds 42–141 × nine pairs | 900 | 0 | 0 |

No skips or expected failures. Each fixture import tests both full document and individual changes. JS lacks numeric64@1 for wide-numbers and list-text@1 for list-text-id. Only wide-numbers is also a fixture. The coverage guard accepted these results. Use the README commands with `--count 100` for the larger generated run.

The [six additions](upstream-candidates.md#six-candidates-added-to-the-suite) contributed 41 passes across the three adapters. The four interoperability scenarios passed all nine pairs each. All adapters passed `escaped-keys`. Rust and JavaScript passed `list-resolve`, while Swift lacked `conflicts@1`.

## Official Swift package

See the [Swift coverage report](swift-coverage.md) for individual cases and direct API observations. The package built from a clean SwiftPM directory with the committed lockfile. No custom Swift or Rust code was added to the dependency.

Swift passed 28 behavioral cases, two fixture imports and 40 interoperability runs. The public API does not expose scalar conflict operation IDs, so 12 behavioral cases, two fixture imports and five interoperability runs requiring `conflicts@1` were unsupported.

The original generator requires `conflicts@1` for every seed, so none of its 500 Swift pairings executed. We added a separate schedule with disjoint scalar keys. All 500 Swift pairings passed that schedule. All hand-authored scenarios, original generator expectations and reference fixtures were retained.

Direct Swift probes loaded both conflict fixtures as documents and as individual changes. They recovered distinct values 456 and 789 at the conflicting frontier. Concurrent equal writes returned a single set member despite two heads. Two further observations matter when interpreting the pass counts. Swift object equality changed across an actor table reorder even though the old handle still worked, and a raw pre-epoch Date round trip lost one millisecond. The [adapter notes](../adapters/swift/README.md) explain the conversions used for portable checks.

The [raw Swift 0.7.2 probe results](swift-probes/0.7.2.json) capture these observations before adapter conversions. Run `adapters/swift/.build/debug/automerge-eval-swift --probe` from the repository root to reproduce them.

## Release comparison

At revision `1826356`, we ran the same JS adapter against a temporary exact install of [3.5.0](https://github.com/automerge/automerge/tree/4d2a8f6bfecfb7f1e4fca126e6d2122ac526f903) and the committed 3.6.0 pin. Both produced 36 passes and 2 unsupported cases. The only report difference was [causal-chain](../scenarios/history/causal-chain.json). After A1 → B1 → A2, A2 depended directly on A1 and B1 in 3.5.0, only B1 in 3.6.0. Both yielded integer 3 and retained all three changes on import. The new head hash changed from `127b5c9e…` to `cd067bc6…`. This matches the upstream changelog and illustrates why freshly generated hash equality would be misleading.

To repeat without changing the pins, run these commands from the repository root.

```sh
mkdir -p generated/older
cp adapters/javascript/main.js generated/older/main.mjs
npm install --ignore-scripts --prefix generated/older --save-exact @automerge/automerge@3.5.0
echo '{"protocol":1,"adapters":{"javascript":{"command":["node","generated/older/main.mjs"],"version":"3.5.0"}}}' > generated/older.json
./automerge-eval run --manifest generated/older.json --json > generated/before.json
./automerge-eval run --adapter javascript --json > generated/after.json
./automerge-eval compare generated/before.json generated/after.json
```

The last command intentionally exits 1 when it finds differences.

## Binding observations

* Seed 42 originally failed across languages. JS getConflicts returned scalar strings and text as primitive strings. The adapter now identifies makeText operations through decodeChange. The original seed and the mixed-string-conflict case pass.
* In 3.6.0, inserting an Int wrapper using list.insertAt produced a nested map with a value field in a local probe. The adapter uses plain numbers. The [list integer probes](upstream-candidates.md#2-compare-integer-types-by-container) distinguish positive integers from zero and negative values.
* In a list with ID 1@aa whose first text ID was 2@aa, getObjectId(list, 0) returned 1@aa. The [implementation](https://github.com/automerge/automerge/blob/bc2d09ef52672fc7b1453d249c2995e9345ea381/javascript/src/implementation.ts#L1318) branches on a truthy property. Until the public API handles this reliably, JS declines the direct list-text profile. These observations describe the tested versions only.
