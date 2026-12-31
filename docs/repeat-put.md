# Repeating a put: intent versus stored operations

A put can leave the visible value unchanged but affect the next merge. This optional checkpoint asks **which operation ID survives**, not just what the key reads. It uses the [register document](register-documents.md) v2 operations, transport, manifest, seed and exit conventions. It adds no general conformance claim.

```sh
./automerge-eval repeat-put --adapter rust --seed 42
./automerge-eval repeat-put --adapter NAME --manifest adapters.local.json --seed 42 --json
```

Require all three of `register-root-bool@1`, `register-document-root-bool@1`, `register-repeat-put@1`, or all of `core@1`, `binary@1`, `changes@1`, `conflicts@1`. The new narrow capability covers just this schedule: ordered batches of up to four changes, up to three concurrent siblings before selection, one or two distinct top-level puts in one edit, and zero or one resulting change. A single edit can produce a delete of only the losers. Neither earlier register capability promised this behavior.

## Expected edit behavior

The following are **pinned observations**, not universal requirements of the file format. For a present root key, its winner has the greatest operation counter, breaking ties by lexicographic actor bytes. In the tested histories only null and Booleans occur.

| Requested value | Expected change |
| --- | --- |
| Same as the sole assignment | No operation. If the entire transaction is redundant, no change, actor sequence or counter consumed. |
| Same as the winner in a conflict | One delete naming every other visible ID. Keep the winner's original ID, even if all values agree. |
| Different from the winner, including a losing value | One new put replacing all visible assignments. |

In the second row the delete depends on **all** current tips, even though its predecessor list excludes the winner. A subsequent overwrite must name the surviving assignment, not that delete. A concurrent sibling outside the author's dependency closure is never a target. The schedules do not test importing an explicitly recorded assignment equal to its sole predecessor.

See `resolve_action` at [Rust 0.13.0](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/op_set2/op_set.rs#L1613-L1639) and [Rust 0.12.0](https://github.com/automerge/automerge/blob/1755d0dbd9a467cb849cf08a5c86e207835f5533/rust/automerge/src/op_set2/op_set.rs#L1467-L1493). The schedules are synthetic. Reference agreement alone is not the oracle: the runner derives expected causal cuts and canonical changes from the requested edits.

## Schedule and evidence

[Eleven vectors](../runner/put-vectors.js) cover singleton null and false, distinct and equal contenders, choosing the winner, loser or a novel value, three contenders, a redundant put before an effective edit at another key, actor resumption, a numeric counter gap and a seeded key with pointer escapes. Each change has one effective operation. A nonempty edit request may produce zero. The cases are not a test of arbitrary transactions.

For each history, run both carrier choices, both reference peers, and both writer roles: **88 routes**. Processes are fresh at each boundary. The initial history and a delayed sibling are generated; the selection and final edit are authored live. The sibling knows only the common base. The final edit writes a third value after joining, so its predecessors reveal exactly which assignments survived.

- **Changes:** the writer imports the initial batch and edits. The other peer imports the initial batch, then the delayed sibling, then the writer's actual delta (possibly empty). It authors a continuation. A fresh process on the first product receives the selection and sibling in the other order, then the actual continuation delta.
- **Documents:** the other peer prepares the initial save. The writer loads it, edits and saves. The other peer loads that file, applies only the delayed sibling, edits and saves again. The first product reopens the final file. No load gets companion changes for the history already in the file. Check all three saves with the [scheduled document witness](register-documents.md).

At the named cuts (`before`, `after`, `joined`, `continued`), check current state, objects, exact conflict identities, heads, graph, actor map and full change exports. Permit only dependency-respecting permutations of the exact expected changes. Check both authors' deltas relative to the heads just before editing. See [vector tests](../tests/put-vectors.test.js) and [scheduler controls](../tests/repeat-put.test.js). `--json` retains expected inputs, recorded deltas and saves within the evidence budget, plus the first failing stage of each failed route. The evidence digest covers scheduled inputs, not verdicts or binaries. Replay using the same revisions and seed.
