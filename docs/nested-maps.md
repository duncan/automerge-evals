# Nested maps: object identity through change exchange

Does an edit to a child follow the path or the original map? This optional v2 checkpoint checks **one level of map objects below the root**. It uses actual changes from both peers, not saved files. The root is implicit; each new child map is identified by the operation that created it.

```sh
./automerge-eval nested-maps --adapter rust --seed 42
./automerge-eval nested-maps --adapter NAME --manifest adapters.local.json --seed 42 --json
```

Require `nested-maps@1` alone for these schedules, or `core@1`, `changes@1` and `conflicts@1` together. No older narrow capability implies this one. The limited capability covers `hello`, `reset`, `create`, `apply`, `edit`, `inspect` and `changes` on one handle per process. Use dependency-first batches without redelivery. Each edit requests a single root or direct child operation at time zero: put a Boolean or null, delete a present key, or put an empty map at a root key. No lists, deeper nesting, nonempty map literals, object handles for editing detached objects, save/load, sync or multi-operation transactions.

## What is checked

- An edit path traverses the visible winning map. A stored child operation names that map's creation ID. A concurrent child edit does not move into a replacement map, resurrect a deleted parent or leak into another map with the same field name. Its original change must still be exportable.
- Materialize every conflicting map's contents, even a losing map. Report `objects` and child conflict pointers only along visible paths. Equal contents do not collapse distinct candidates. Compare keys byte-exactly and escape each JSON Pointer segment separately.
- Require the [pinned authoring choices](repeat-put.md) for scalar repeats, including empty deltas. A put of an empty map makes a new identity. Require the exact current change encoding, not just equal materialized state. This is a bounded compatibility target, not a claim that every possible writer must choose the same edits.

The [runner](../runner/nested-maps.js) pairs the candidate with Rust and JavaScript, swapping roles for each pair. Two fresh processes import a common generated base, possibly empty. Actor `bb` authors the left branch, `bb00` the right. Each receives the other branch's actual change bytes **after** its own branch. After the join, the left author edits and sends its delta; then the right author edits and returns its delta. Check full observations, graph and exact dependency-ordered exports at the base, after every local request and after every delivery. Check local deltas relative to the preceding heads. The [model](../runner/map-model.js) projects registers by object and key independently of peer output.

Two histories stage the branch deliveries one change at a time. In `late-loser`, a receiver first sees the losing object, then a child assignment and an overwrite on that already-hidden map. In `revealed`, an independent delete of the winning map must reveal the other map with its original ID and contents. A third history, `hidden-conflict`, imports a losing map with a child conflict: only its winning child is materialized, with no child conflict pointer on the visible map. There are no historical reads to inspect a permanently detached object directly.

Seventeen histories × two peers × two roles = **68 routes**. Examples include two parents with the same field, simultaneous parent and child conflicts, detached and recreated maps, concurrent equal maps, mixed scalar/map conflicts, repeats, and composed/decomposed keys. One vector varies a child key with the seed. `--json` retains the scheduled inputs and completed edit groups; the digest covers inputs only. Replay at the same revisions with `--seed`. Exit 0 requires every route; 1 means failed or unsupported, 2 infrastructure or usage error. See [model controls](../tests/map-model.test.js) and [route controls](../tests/nested-maps.test.js).
