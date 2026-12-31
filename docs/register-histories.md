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

## Live routes

Four routes per seed: pair the candidate with Rust and JavaScript in turn, in both roles. For writer W and reader R, launch W, R, W in three fresh processes. Deliver only previously checked bytes from the live source's full export, filtering out the receiver's known changes without reordering. After each edit and delivery check the affected replica's state, conflicts including IDs, objects, heads, graph, authors, full export and exact delta since its preceding tips. Independent changes may permute; dependency inversions, omissions and duplicates fail. Recheck all three against the common cut.

The first replica saves. A fresh R loads that file without companion changes, resumes `bb`, and puts a different Boolean at the first key (true unless true already wins). Check the new change, save and reopen on a fresh W. Check both files against the [document witness](register-documents.md); do not compare file bytes.

`--count` is 1–100 consecutive seeds (default 1) within the nonnegative 31-bit range. Omit `--seed` to choose a random start. Retain `--json` for failures: it includes the generated schedules, reference revisions, status, expected continuation tips, captured saves and the first failing stage per route (zero-based `step` during live edits and deliveries). Replay one history at the same revisions with its `seed` and `--count 1`. The digest covers scheduled inputs only. As in [repeat-put](repeat-put.md), unsupported is not passing; exit 0 requires every route, 1 signals failure or unsupported, 2 indicates infrastructure or usage errors.
