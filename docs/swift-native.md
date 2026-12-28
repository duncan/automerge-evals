# Direct Swift evidence

Keep these results **beside** a [strict upgrade bundle](swift-evidence.md). They don't change it, its exit code or any adapter result. There is no matching probe for `swift-fork` yet: `unavailable` is not a failure, a pass or evidence about which APIs the fork offers.

## Capture and verify

On macOS, immediately after capturing the upgrade, use the same clean checkouts and binaries. Choose a new directory outside the bundle, with an existing parent:

```sh
node runner/swift-native.js capture generated/upgrade generated/native
node runner/swift-native.js verify generated/upgrade generated/native
```

Capture checks the source bundle against the live build inputs and executable digests before and after the probe. It checks pinned probe and fixture bytes, then uses the existing `adapters/swift/.build/debug/automerge-eval-swift --probe` from the evals root. No rebuild, wire requests or fork execution. Even for a filtered upgrade the direct probe runs in full.

Copy both directories for offline review. Verification needs only a trusted checkout of this verifier and its root Node dependencies. It verifies the original bundle, then reconstructs both native reports from the archived process record and output and requires an exact match, including raw SHA-256 digests. It never runs archived commands. As with the upgrade bundle, this checks consistency, not authenticity or which code was linked. Don't reformat the files.

Both commands print a JSON summary. Exit 0 means consistent evidence, **not** that all assertions passed. Invalid input, a failed launch, timeout or malformed successful output exits 2. A nonzero probe exit or signal also makes capture exit 2, but leaves verifiable `error` evidence: the probe emits a single result, so no individual check can be credited (`not-run`). Verification of such evidence exits 0. Treat incomplete directories as invalid.

## Inspect the evidence

- `swift-api.json` and `stderr.txt` preserve stdout and stderr verbatim; stdout may be incomplete on process error. `process.json` records exit code and signal.
- `swift.json` and `swift-fork.json` use `swift-native/v1`. Each binds the exact upgrade index SHA-256, evals revision, build identity and executable digest. The baseline also identifies the [probe source](../adapters/swift/Sources/Probes.swift) at that revision, invocation, raw digests and checks. The fork contains no checks. `verify(bundleDir, dir)` returns the verified reports keyed by build name.
- Check IDs are the top-level probe keys. Compare only matching IDs, check revisions and inputs. Review the pins and bump affected check revisions when changing probe semantics, inputs or expectations.

`rawDate`, `objectAfterMerge`, `loadedTextEncoding`, `equalAssignments` and `unicodeMarkNames` are **observation-only**. In particular, compare `rawDate.inputMs` and `returnedMs` directly: [the adapter adjusts Date writes](../adapters/swift/README.md#what-the-public-api-permits), but the probe does not. Keep Unicode scalar sequences and raw patch entries intact; don't infer operation identities or multiplicity from a set of distinct values.

On Swift 0.7.2, `unicodeMarkNames.textPatches` [varies between runs of the same binary](../adapters/swift/README.md#canonically-equivalent-mark-names). The splice can retain U+00E9 → 2 or U+0065 U+0301 → 1. Both lose a name and pair the surviving name with the other value. A switch between these outcomes alone is not evidence of a change between builds.

Only two checks have `passed` or `failed` outcomes. Their invariants come from the original edits, not a prior Swift run or the fixtures' recorded observations. For both whole-document load and applying the changes, [conflict-reload](../scenarios/persistence/conflict-reload.json) has concurrent assignments of 456 and 789 to `x` at the current heads. [historical-conflict](../scenarios/history/historical-conflict.json) resolves them to 7, but both must still be readable at the resolution's dependencies. These checks cover sorted integer values only, not conflict IDs, ordering of concurrent operations or full fixture fidelity.
