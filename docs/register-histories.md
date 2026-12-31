# Generated root-register histories

Can an implementation keep the right conflicts and author the right next change after **overlapping** deliveries? This optional v2 checkpoint composes the [repeat-put observations](repeat-put.md) with a set-based model. It does not rely on majority agreement between peers. It is separate from scenario generation, the readiness gate and timing tests.

```sh
./automerge-eval register-histories --adapter rust --seed 42 --count 10
./automerge-eval register-histories --adapter NAME --manifest adapters.local.json --seed 42 --count 10 --json
```

Use `register-histories@1` alone for this exact schedule family, or `core@1`, `binary@1`, `changes@1` and `conflicts@1` together. Earlier narrow profiles do not imply this one. The same operations and tagged values as [register documents](register-documents.md) apply. Each process holds just one document. Require exact UTF-8 keys, uncompressed document exchange and ordered batches of previously unseen changes. No sync, duplicate or dependency-missing deliveries, nested values, empty commits, multiple operations in one change or compression.

## Generator and model

Each [seed](../runner/history-schedule.js) gives three actors (`bb`, `bb00`, `bc`), 14–18 edit requests before persistence and at most 29 total steps before persistence. Edits put null or a Boolean at one root key or delete a present key. Deliveries take **all** missing changes from a source, not just its most recent local change. Value choices, keys, roles, directions, branches and final distribution vary. A fixed structure ensures that every history exercises:

- A redundant put with no new counter or change; three concurrent first assignments; overlapping resolutions of two pairs, including an equal-valued conflict.
- Deletion and reinsertion, a resumed actor whose next operation counter jumps, and distinct keys `é` and `e` + U+0301.
- Further edit pairs interleaved with deliveries and a final exchange to reach the same change set by different paths.

The [model](../runner/history-model.js) knows the set of changes at each replica. It constructs each effective change from that actor's causal cut, computes the hash from the canonical bytes and tracks dependency tips separately from overwritten assignments. It requires all replicas to know the complete history at the end. It uses the runner's shared byte encoder, not an adapter. This tests compatibility with pinned authoring choices, not every valid representation of an edit.

**Coverage limits.** Explicit deletes here follow a put to the same key, so they never directly delete multiple conflicting assignments. Use [the fixed register cases](registers.md) for that behavior. Three-way conflicts are possible but uncommon. Use seed 5796 for a winner-preserving edit among three candidates, 16587 for replacement of all three, and 142 for a three-way conflict at reload. Only `bb` resumes after a document load, and each `changes` query uses either the empty frontier or the same replica's earlier heads.

## Live routes

Four routes per seed: pair the candidate with Rust and JavaScript in turn, in both roles. For writer W and reader R, launch W, R, W in three fresh processes. Deliver only previously checked bytes from the live source's full export, filtering out the receiver's known changes without reordering. After each edit and delivery check the affected replica's state, conflicts including IDs, objects, heads, graph, authors, full export and exact delta since its preceding tips. Independent changes may permute; dependency inversions, omissions and duplicates fail. Recheck all three against the common cut.

The first replica saves. A fresh R loads that file without companion changes, resumes `bb`, and puts a different Boolean at the first key (true unless true already wins). Check the new change, save and reopen on a fresh W. Check both files against the [document witness](register-documents.md); do not compare file bytes.

`--count` is 1–100 consecutive seeds (default 1) within the nonnegative 31-bit range. Omit `--seed` to choose a random start. Retain `--json` for failures: it includes the generated schedules, reference revisions, status, expected continuation tips, captured saves and the first failing stage per route (zero-based `step` during live edits and deliveries). `expectedHeads` is the predicted final frontier; `inspectedHeads` records the expected and actual tips when observation comparison fails. A stage identifies the active check, not necessarily the origin of an asynchronous process failure. Replay one history at the same revisions with its `seed` and `--count 1`. The digest covers scheduled inputs only. As in [repeat-put](repeat-put.md), unsupported is not passing; exit 0 requires every route, 1 signals failure or unsupported, 2 indicates infrastructure or usage errors.

## A version difference is not necessarily a merge defect

At seeds 42–51, Rust 0.12.0 and JavaScript 3.5.0 each passed 28/40 routes against this **current authoring** target. The 12 failures per build came from six edits (each paired with two reference peers). Each older author listed its own preceding change as an extra direct dependency although a current tip already included it transitively. The operation bytes were identical after the dependency list. The graph and hash were not. See [the upstream change](https://github.com/automerge/automerge/commit/75aac8a069afac57c78cb471ab6c6df0ab5f57aa).

For a small example, commit `x=true` as `aa`, then `x=false` as `bb` observing that commit, then `x=true` as `aa` observing both (time zero, one put per commit). The [current head](../tests/history-model.test.js) is `97425426198593682e6b4cabcfa7fb74938fc2bf1bb7e7f998f7a4a38ef77df3`; the older one is `4cffa29df45eb021cd511c174f569d2aacc1c80d60dbb808d00c472691a5ddd3`. Both preserve the same causal ancestry. The checkpoint retains the failures: do not normalize an imported graph or infer a loss of data from the different authorship policy.
