# Plain lists across document boundaries

An empty array can mean no item was ever inserted, or that every item was deleted. Only the second history can receive a delayed insertion anchored to an invisible item. This checkpoint tests whether a standalone document preserves enough information to tell those histories apart and keep editing.

```sh
./automerge-eval list-documents --adapter rust --seed 42
./automerge-eval list-documents --adapter NAME --manifest adapters.local.json --seed 42 --json
```

Require both `root-list-null-bool@1` and `root-list-documents@1`, or the full set `core@1`, `binary@1`, `list@1`, `changes@1`, `conflicts@1`. The extra narrow capability covers `save` and `load` for these uncompressed histories only. This does not widen [list change exchange](list-changes.md) to other values, multiple operations per change, general list creation, compressed documents or sync. It is independent of the readiness roster and ordinary fixture scores.

## Six fresh processes, five files

The [runner](../runner/list-documents.js) uses the ten [list histories](../runner/list-model.js) and three additional histories, in both branch orders, against Rust and JavaScript, with each product in each role. That makes **104 routes**. The seed varies one exact key, not the topology. Use A and B for the two products (`reader` and `writer` in the report).

1. A imports a generated base plus the first branch and saves `prefix`.
2. B loads `prefix`, receives only the unseen branch one change at a time, then saves `joined`. Each branch was generated against the base alone.
3. A loads `joined` as `bb`, authors the next edit and saves `next`.
4. B loads `next` as the right actor (`bb00`, or `0100` in `shifted-replace` and `numeric-order`), authors the second edit and saves `last`.
5. A loads `last` as `bc`, authors the third edit and saves `fresh`.
6. B loads `fresh` and checks the result.

Every load gets the preceding process's file and an actor, never a companion history. Check all six observation fields and the complete canonical change bytes at each load, delivery and edit. Only dependency-respecting permutations are allowed. Check each live edit's exact delta from the previous heads, including no-ops.

- In forward `late-tombstones`, the first file contains two invisible slots. Late inserts name these slots. A subsequent concurrent put restores one of them ahead of its already visible descendants.
- In `shifted-replace`, the joined file contains a conflict at visible index 0 after a deleted slot. Both assignments must survive loading and be named by the new put.
- In `numeric-order`, successors and replacements sort by numeric counter (9 before 10), and sibling insertions with equal counters sort by descending actor bytes (`bb` before `0100`).
- In forward `bare-list`, `prefix` contains just the list creation. In forward `empty-again`, the same visible state hides a deleted insertion. A concurrent replacement makes the item visible again. Repeating that value after loading must not consume a sequence number. The next delete empties the list again before the fresh actor inserts at the head.

## File witness and replay

The [witness](../runner/register-document-witness.js) checks each save against scheduled transactions, not against a companion export. It verifies the actor table, history, immediate dependencies, heads and optional head indices. The root creation comes first. Insertion rows retain their anchors; replacements name their own slot. Each slot's assignments appear together before its children, including when none of those assignments remains visible. Successor links must account for every overwritten or deleted assignment. Deletes have no separate physical rows. This list profile requires successor IDs in ascending counter then actor-byte order, as observed on the pinned peers. Register and map witnesses still check successor membership without requiring order. This is not a general validator. A real peer must also load each file; the products need not produce identical file bytes.

`--json` retains the scheduled inputs and reference revisions, files up to 4096 bytes each, completed edit deltas (oversized or multiple-change responses recorded as `null`) and the first failing stage per route. Retain the command, revisions and seed. The digest covers scheduled inputs, not a binary or verdict. Exit 0 requires every route, 1 means failed or unsupported, 2 means usage or infrastructure error. See [witness controls](../tests/list-document-witness.test.js) and [route controls](../tests/list-documents.test.js).
