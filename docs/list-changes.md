# Plain list change exchange

Which item does a replica edit after merging three identical values? The visible array alone cannot tell. The change it writes names the exact insertion slot and all superseded assignments. This optional checkpoint tests those identities without requiring an element-ID API.

```sh
./automerge-eval list-changes --adapter rust --seed 42
./automerge-eval list-changes --adapter NAME --manifest adapters.local.json --seed 42 --json
```

Require `root-list-null-bool@1` or **all** of `core@1`, `list@1`, `changes@1`, `conflicts@1`. The narrow profile uses protocol 2 `reset`, `create`, `apply`, `inspect`, `changes` and `edit`. Import one root list, then insert, replace or delete null and Boolean items by in-bounds index, one operation per change, time zero and no message. Dependencies arrive first and only new changes are delivered. No general root editing, document saves, missing dependencies, cursors, nested values, text or sync. This is separate from scenario scores and the readiness roster.

## Three processes per route

The [runner](../runner/list-changes.js) pairs the candidate with Rust and JavaScript in both roles. Ten [histories](../runner/list-model.js) give **40 routes**. Only the base changes are generated. All later transfers use the actual exported changes.

1. Actors `bb` and `bb00` (`0100` instead of `bb00` in `shifted-replace`) import the same base in separate processes and each edit it independently. Deliver the right branch to the left one change at a time, and the left to the right in one batch.
2. Resume `bb` on the joined history, deliver its edit to the right replica, edit there and return the delta.
3. A fresh process of the left product imports the base, right branch, left branch and both continuations together. Edit as `bc` and deliver the new change to both original replicas.

Check all six observation fields and the complete set of exact change bytes after each edit and delivery. Independent changes may permute, but dependencies must come first. Also check every edit's exact delta from the preceding heads, including empty deltas.

## What distinguishes the histories

- `empty-middle`, `counter-first`: a head insertion can land between siblings; numeric counter 10 precedes 9 even if actor order suggests otherwise.
- `dead-sibling`, `late-tombstones`: a deleted slot emits no item but keeps its subtree. At the latter's left replica, `[null]` becomes `[null,true]`, then `[null,true,false]`, then `[null,false,true,false]` as a concurrent replacement restores an earlier slot.
- `put-delete`, `both-delete`: a concurrent replacement survives a delete it did not see. Two deletes of one slot must not consume a neighbour. An unchanged single value must not allocate an operation.
- `different-puts`, `equal-puts`: conflict pointers follow visible indices. Retain equal assignments by ID. Repeating a winner removes just the losers, while explicit deletion targets all candidates.
- `shifted-replace`: deleting the first slot moves the conflict on the second to visible index 0. At equal counters `bb` beats `0100` by actor bytes, not length. A new null assignment must replace both candidates.
- The seeded history varies the exact root key. An imported counter gap places the original insertion at 64. After replacement and two concurrent inserts all three items read false. Editing index 1 exposes sibling order through the new change bytes.

Convergence and preservation of unnamed concurrent assignments are independent checks. The precise ordering, winner selection, [repeat-put policy](repeat-put.md) and canonical changes target the pinned products, not a general format guarantee. In the model each insertion attaches to the original slot immediately before the gap, or to the head. Siblings sort by descending counter then descending actor bytes, with each subtree visited in full. Replacing a value does not move its slot. See [model controls](../tests/list-model.test.js) and [route controls](../tests/list-changes.test.js).

`--json` retains the scheduled inputs, reference revisions, branch and probe deltas on completed steps, roles and first failing stage per route. The evidence digest covers inputs, not a binary or verdict. Retain the revisions and rerun with `--seed`. Exit 0 requires all routes, 1 means failed or unsupported, 2 means usage or infrastructure error.
