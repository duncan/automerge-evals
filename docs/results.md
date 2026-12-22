# Binding observations

Behavior that the pass counts do not show, found while building the adapters. For current counts, see the [results by version](../README.md#results-by-version) and the reports in each [Evaluate run](../.github/workflows/evaluate.yml).

## Official Swift package

These observations come from upstream automerge-swift 0.7.2, built from a clean SwiftPM directory with the committed lockfile and no custom Swift or Rust code.

The public API does not expose operation IDs for scalar conflicts, so cases that require `conflicts@1` are unsupported. The default random schedule needs them for every seed. The disjoint schedule gives each writer its own scalar key, so Swift can run it.

Direct Swift probes loaded both conflict fixtures as documents and as individual changes. They recovered distinct values 456 and 789 at the conflicting frontier. Concurrent equal writes returned a single set member despite two heads. Two further observations matter when interpreting the pass counts. Swift object equality changed across an actor table reorder even though the old handle still worked, and a raw pre-epoch Date round trip lost one millisecond. The [adapter notes](../adapters/swift/README.md) explain the conversions used for portable checks.

The [raw Swift 0.7.2 probe results](swift-probes/0.7.2.json) capture these observations before adapter conversions. Run `adapters/swift/.build/debug/automerge-eval-swift --probe` from the repository root to reproduce them.

## Release comparison

At revision `1826356`, we ran the same JS adapter against a temporary exact install of [3.5.0](https://github.com/automerge/automerge/tree/4d2a8f6bfecfb7f1e4fca126e6d2122ac526f903) and the committed 3.6.0 pin. Both produced 36 passes and 2 unsupported cases. The only report difference was [causal-chain](../scenarios/history/causal-chain.json). After A1 → B1 → A2, A2 depended directly on A1 and B1 in 3.5.0, only B1 in 3.6.0. Both yielded integer 3 and retained all three changes on import. The new head hash changed from `127b5c9e…` to `cd067bc6…`. This matches the upstream changelog and illustrates why freshly generated hash equality would be misleading.

To repeat the comparison, run a scenario with `--adapter javascript` and `--adapter javascript-3.5.0`.

## JavaScript

* Seed 42 of the first generator originally failed across languages. JS getConflicts returned scalar strings and text as primitive strings. The adapter now identifies makeText operations through decodeChange. The original seed and the mixed-string-conflict case pass.
* In 3.6.0, inserting an Int wrapper using list.insertAt produced a nested map with a value field in a local probe. The adapter uses plain numbers. The [list integer probes](upstream-candidates.md#2-compare-integer-types-by-container) distinguish positive integers from zero and negative values.
* In a list with ID 1@aa whose first text ID was 2@aa, getObjectId(list, 0) returned 1@aa. The [implementation](https://github.com/automerge/automerge/blob/bc2d09ef52672fc7b1453d249c2995e9345ea381/javascript/src/implementation.ts#L1318) branches on a truthy property. Until the public API handles this reliably, JS declines the direct list-text profile. These observations describe the tested versions only.
