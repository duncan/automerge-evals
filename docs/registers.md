# Concurrent root registers

Can peers agree on which assignments are still present, even when they show the same value? `registers` is a bounded change-only checkpoint, separate from linear [exchange](exchange.md) and ordinary scenario results. It does not test document encoding, patches, arbitrary merging or sync.

```sh
./automerge-eval registers --adapter rust --seed 42
./automerge-eval registers --adapter javascript --seed 42
./automerge-eval registers --adapter NAME --manifest FILE --json > registers.json
```

Use the locked JavaScript install and built Rust adapter from [versions.json](../versions.json). Only the candidate comes from the optional manifest. Each reference also runs as the candidate in the first two controls. The reference products share Rust core lineage; neither supplies the expected answers. For a new build, freeze it before the last command. Retain the output, evaluator revision and executable identities. Replay with `--seed N` at that revision. `evidenceSha256` covers the scheduled expectations, **not** the verdict, actual replies or binaries. A seed varies one recipe, not the eight fixed controls. Only the scheduled cases count. No unsupported or failed route earns a pass. Exit 0 requires all routes, 1 means failed or unsupported, 2 indicates infrastructure error. A route failure is not automatic attribution to either peer.

## Admission and wire contract

Use [protocol v2](protocol.md) including serial JSON Lines, a 15-second call deadline, version check and clean EOF. An eligible adapter advertises `register-root-bool@1` or all three of `core@1`, `changes@1`, `conflicts@1`. The narrow option promises only this schedule. `exchange-root-bool@1` or value-only conflict reporting is insufficient. This is a subset of existing requests and replies, not a new scenario capability for general map operations.

One handle `a` per fresh process. Use `reset`, `create` with explicit actor, `apply` with one new uncompressed canonical type-1 change at a time in dependency order, `inspect`, `changes` with `since`, and `edit` with `do` containing one root `put` of a tagged null or boolean or `del`. One edit, one change; time zero by omission, no message, no other extensions. For example, the resolution of the equal-values case is:

```jsonl
{"op":"edit","doc":"a","do":[["del",["x"]]]}
```

Before the delete, `state.x` is `{"bool":true}` and `conflicts["/x"]` must include **both** `2@bb` and `2@bb00`, each with that same tagged value. After it, `x` is absent, not null. The exported change must name both predecessors. This is stronger than comparing distinct values, or deleting just the winner and hiding the loser.

## Schedule and basis

[Generate](../runner/register-vectors.js) a base B and independent children L and R. Each depends only on B. Project each causal cut separately. For a key, remove every assignment named by a visible overwriting operation, including those named by deletes. Deletes add no candidate. A surviving null is a candidate. Include all remaining IDs when there are at least two. Compare positive counters numerically, then actors by lexicographic bytes. The largest wins. This winner convention and the exact uncompressed writer encoding are pinned behavior for this experiment, not consequences of convergence. See the [binary notes](binary-format.md) and [conflict observation contract](protocol.md#observation).

| Vector | Distinction |
| --- | --- |
| `distinct-keys` | Resolving one register leaves its sibling key untouched |
| `different-values` | `bb00` sorts after its prefix `bb`; key `a/~` uses pointer `/a~1~0` |
| `different-delete` | Delete both competing replacements of an earlier null |
| `equal-values` | Keep both IDs until explicitly removed |
| `delete-put` | Deleting a common ancestor does not delete a concurrent put |
| `both-delete` | An absent register can be written again without assignment predecessors |
| `counter-gap` | Counter 10 beats 2 despite actor and decimal string order |
| `resume-winner` | `02` beats `0100` and resumes at sequence 2; actor index zero is the second predecessor |
| `seeded-N` | Vary root keys and resolution actor deterministically |

For each vector use two sibling orders × two references × two choices of writer. In each route the writer imports B, then one sibling, then the other. The resolution depends on both tips and starts at one above the highest observed counter. The reader receives the opposite sibling order in a fresh process, then **only the actual resolution change exported by the writer**, never the generated substitute. Each product is tested as writer and reader. No handle is shared between alternatives.

Check every prefix's state, empty child objects, exact conflict entries, actor map, heads, graph and full batch. Permit sibling permutation only, never a dependency inversion. Also check each sibling export relative to the other tip and the exact resolution export relative to both tips on both processes. Optional metadata, marks, spans and conflict values must agree if present. The independent expectations use a small projection and binary encoder, not a general change decoder. [Vector tests](../tests/register-vectors.test.js) pin the fixed hashes and check columns. [Scheduler tests](../tests/registers.test.js) inject incorrect observations and exports; simulated peers are not interoperability evidence.
