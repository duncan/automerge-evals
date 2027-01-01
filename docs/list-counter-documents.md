# List counter documents

```sh
./automerge-eval list-counter-documents --adapter rust --seed 42 --json
```

**The pinned Rust command exits 1.** The [CI characterization](../tests/check-list-counter-documents.js) checks the exact failures and the successful reload controls, not an adjusted score. Require `list-counters@1` and `list-counter-documents@1` together, or the full set `core@1`, `binary@1`, `list@1`, `counter@1`, `changes@1`, `conflicts@1`. Select another candidate with `--adapter NAME` and optionally `--manifest FILE` ([protocol](protocol.md)). Limit: 64 changes, 4096 bytes per save.

## What must survive

Combine [list counter semantics](list-counter-changes.md), [list file layout](list-documents.md) and [counter payloads](counter-documents.md), with the same pinned sources, one operation per change, time zero and signed 32-bit operands. Every handoff is one standalone uncompressed document. No private state, companion change batch or equality requirement on whole files.

The independent requirement is preservation of history and future behavior: the same assignments, totals, hidden slots, insertion anchors, conflicts, heads and post-load edits. In particular a slot can disappear even when neither concurrent branch removed it outright. Its children must remain in order. A late put can also restore a deleted slot, but must not inherit increments of the old value.

The [witness](../runner/register-document-witness.js) checks the scheduled transactions, not an adapter's own explanation of its file. Pinned layout: creation first; each insertion in structural order, immediately followed by all puts **and increments together** for that slot by ascending operation ID, then children. An insertion names its anchor; a put or increment names the original slot. Keep all bases and deltas, even for invisible items. An increment has its own row, appears as a successor of every assignment it named, and has no successors itself. Delete operations appear only through the successor links of the assignments they remove. Raw bytes follow physical row order. This is not a general file validator.

## Six handoffs, seven fresh processes

[Schedules](../runner/list-counter-documents.js): 17 histories × two branch orders × two references × two assignments of products to roles A (`writer`) and B (`reader`) = **136 routes**. Both roles write. Some histories have empty branches, so the two orders need not yield different inputs. The seed varies one history. Each load uses just the preceding file, with an explicit actor. Check all six observation fields and exact full change exports after loads, edits and deliveries. Check each live edit's exact delta from the previous heads, including no-ops. Validate each save before passing it on.

1. A imports the base and first branch. Save `prefix`.
2. B loads `prefix`, applies the other branch one change at a time and saves `joined`.
3. A loads `joined` as `bb`. Candidate A authors `next`; reference A receives the generated change if effective. Inspect **before** saving `next`.
4. B loads `next` as `bb`, authors `follow` and `then` if scheduled and saves `continued`. In the two #1847 histories, B must target slot `4@aa` after reloading the increment.
5. A loads `continued` as the right actor, receives `late` from the original right branch, authors `last` and saves `last`.
6. B loads `last` as `bc`, authors `fresh` and any `final` edit, then saves `finished`. Only when B is a reference in `hidden-counter`, supply `fresh` instead of asking it to increment under a plain winner. `final` is still live.
7. A loads `finished` and checks the result.

Generated inputs are not live edits. The report retains the actual saves and live edit deltas. An inspection failure stops the route: unlike the [change-only diagnostic](list-counter-changes.md), it never continues from a known bad view. A live indexing fault that leaves reads intact and disappears on reload can escape this suite. Use both checkpoints. The products alternate, so this tests cross-product reopening, not whether a candidate can reopen its own encoding.

## Controls

The twelve change histories are split at the first `next` request. `vanished-anchor` adds a younger sibling and a delayed child of an emptied slot. `restored` replaces the missing item on an unseen branch. `many-links` reaches 64 changes with 62 successors on one insertion. `bare` starts with no items, and `siblings` mixes IDs near 9 and 10 with different actor lengths and signed payload widths.

Rust 0.13.0 fails eight live inspections in `counted-once` and `zero-once` ([#1847](https://github.com/automerge/automerge/issues/1847)). JavaScript 3.6.0 also fails those eight, four unequal-total reads, four integer insertion deltas and twelve increments under a plain winner. Four of the latter are in role B when authoring `fresh`. Both products can reload the generated #1847 increment and write the right follow-up. They share core code; agreement alone is not proof.
