# Nested maps through document exchange

Can a fresh process recover the identity and contents of a map that is not currently visible? This optional checkpoint extends [nested change exchange](nested-maps.md) to uncompressed document saves and post-load writes. It is separate from the readiness gate, fixture scores and general document support.

```sh
./automerge-eval map-documents --adapter rust --seed 42
./automerge-eval map-documents --adapter NAME --manifest adapters.local.json --seed 42 --json
```

Require `nested-maps@1` and `nested-map-documents@1` together, or `core@1`, `binary@1`, `changes@1` and `conflicts@1`. The additional narrow capability covers `save` and `load` for the scheduled histories only. One handle per process, one operation per change, one map level below the root, no compression, partial imports or redelivery. The change-only capability alone does not promise persistence.

## Five fresh processes, four documents

The [runner](../runner/map-documents.js) uses the same 17 [input histories](../runner/nested-maps.js) in both branch orders, paired with Rust and JavaScript and with both product roles: **136 routes**. Let the two products be A and B. A load receives just the actual file and the actor for the new handle, never a companion batch for the file's history.

1. A imports a generated prefix and saves it. The prefix is the common base plus one branch. For `late-loser` and `revealed` include the first change of the other branch too. This carries a map conflict across the first boundary in both orders of `late-loser` and the forward order of `revealed`.
2. B loads that file and applies only the unseen suffix of the other branch, if any. It saves the join **before** resolution.
3. A loads the join as `bb`, issues the next edit from the vector and saves again.
4. B loads as `bb00`, issues the final edit and saves.
5. A reopens that final document.

The prefix and suffix use the [model](../runner/map-model.js), not peer-authored branches. The two subsequent edits are live. In the forward `revealed` route, the first file contains a losing map. A delayed delete removes the competing map after load. The original ID and its contents must reappear intact. In the reverse `late-loser` route, the delayed assignments must update the contents of a map that is already hidden.

Check every load, delivery and local edit against the expected observation and complete canonical change set, allowing only dependency-respecting permutations. Check each edit's exact delta from the preceding heads, including an empty delta for a redundant request.

## Evidence and limits

The [document witness](../runner/register-document-witness.js) checks each save separately, without requiring byte-identical files. It checks the actor table, history rows, immediate dependencies, heads and optional head indices. Operation rows are ordered by object (root first, then creation ID), UTF-8 key and assignment ID. Nullable object actor and counter columns must agree; omit both for root-only rows. Include every map creation and scalar assignment, even on detached objects. Deletes have no physical row: the exact successor IDs must account for them at the right object and key. This is a bounded witness against scheduled transactions, not a general file validator or a replacement for a real load.

`--json` retains the input vectors, saves, edit deltas and first failing stage per route within the evidence budget (4096 bytes per file; oversized or multiple-change deltas recorded as `null`). The input digest is shared with `nested-maps` for the same vectors and reference revisions; it does not identify a suite, result or binary. Retain the command and revisions and replay with `--seed`. Exit 0 requires every route, 1 is failed or unsupported, 2 indicates infrastructure or usage errors. See [route controls](../tests/map-documents.test.js) and [witness controls](../tests/map-document-witness.test.js).
