# List counters: an increment and the edit after it

```sh
./automerge-eval list-counter-changes --adapter rust --seed 42 --json
```

The pinned Rust command is **expected to exit 1**. Its report is a failure, not a baseline to imitate. Use `--manifest FILE` for another candidate. Require `list-counters@1` or `core@1`, `list@1`, `counter@1`, `changes@1` and `conflicts@1` together. The two separate narrow list and root counter capabilities do not imply their combination. No documents, patches, compression, overflow or multi-operation changes. See [protocol 2](protocol.md) and [exchange process rules](exchange.md).

## One slot contributes one visible position

Combine the [list ordering model](list-changes.md) and [counter rules](counter-changes.md), with their pinned sources and bounds. Start with one imported root list. Use null, Boolean, signed integer and counter values. Inputs fit signed 32 bits, totals can be wider. One operation per change, time zero, no message. The [model](../runner/list-counter-model.js) tracks the insertion ID separately from each assignment at the slot. An increment names the original insertion as element, not the most recent put. Its predecessors are **all** assignments visible there to its author, not earlier increments. Require at least one counter. Add to each named counter once, remove the named plain values and leave unseen values alone. Zero also records a change. Compare repeat puts against the current typed winner. These edit and encoding choices are pinned observations.

Independent invariants: a slot with multiple values occupies one position; a slot with no values occupies none but retains descendants. Delivery order cannot change a join, reattach an increment to a replacement or revive a removed counter. If two replicas at the same heads issue the same edit with the same actor and metadata, the targeted slot must not depend on which one authored the previous increment.

## A discriminating pair

In `counted-once`, start with `[true,true,false,null]` at key `a/~`. Three concurrent puts at item 0 in operation ID order assign counter 0, null, counter 0. Increment item 0 by one. Both counters now hold 1; the null is gone. Delete item **2**, which is still `false`. Compare two paths for actor `bb`:

- Author the increment, inspect immediately and issue the deletion in that same process.
- Receive that identical increment in a separate process, inspect and issue the same deletion.

The deletion must name insertion `4@aa` in both. The [related regression](../scenarios/regressions/list-increment-conflict.json) and [#1847](https://github.com/automerge/automerge/issues/1847) explain why a reload-only check misses this. A live read can show a duplicated item or an extra conflict pointer. A following edit can then permanently name the wrong item. `zero-once` shifts the conflict left before adding zero and replacing the next item. `plain-lowest` puts the plain value below both counters as a control.

## Schedule and scoring

[Twelve histories](../runner/list-counter-changes.js) × two pinned references × two candidate roles = **48 routes**. A pass requires all 48. Seed variation changes one history's exact key and signed operands. The input digest covers the schedules and pinned revisions, not the outputs. Each process starts fresh; generated inputs are never credited as live edits.

1. A (`writer`, `bb`) and B (`reader`, `bb00`) import the same base and make their left and right edits. A receives right one change at a time.
2. Candidate A authors `next`. For reference A the runner generates `next` against the same cut. Exception: for the two paired schedules above, a fresh candidate process as `bb` imports the joined history, receives just the predicted increment, and authors the follow-up itself (`follow`). A receives that pair. This avoids requiring a broken reference author in order to judge another product.
3. B authors `late` from its right branch before seeing A's work. B receives left and next together, A receives late. B authors `last` and returns it to A.
4. Fresh C (same product as A, actor `bc`) imports base, right, late, left, next and last together. C authors `fresh`, returned to both. Only for `hidden-counter` with a reference C is this sequence generated and applied instead.

After each live edit require the exact delta from prior heads, even for no change. Check the six observation fields and the full dependency-first export after edits and deliveries. Keep authored deltas in the report. In the two paired schedules, if the increment delta matches but the live observation differs, also collect the next edit's delta as a diagnostic `probe` in that same process. The route remains failed even if the follow-up is correct. If the diagnostic is interrupted, `firstFailure` retains the original stage and error while the top-level fields describe the interruption. Never deliver diagnostic bytes to another process. A rejected edit or broken process is itself a failure or infrastructure error, not evidence of a wrong slot.

Other histories check increments under a plain winner (`hidden-counter`), unequal totals and a late edit affecting just one base (`partial-late`), removed and replaced targets (`deleted-late`, `replaced-late`), an invisible slot that still anchors children (`emptied-slot`), current totals and types after movement (`shifted-sum`), both signed limits (`wide-total`), negative integer insertion (`typed-insert`) and edits on a key beginning with U+FEFF (`seeded-N`).

## Reference failures remain visible

The [CI check](../tests/check-list-counter-references.js) requires the pinned products' actual failure exits, stages, diagnostic change hashes and passing receiver controls. It does not modify scores. At seed 42, Rust 0.13.0 fails four author routes in the paired schedules. JavaScript 3.6.0 also fails those four, two unequal-counter reads ([#1829](https://github.com/automerge/automerge/issues/1829)), four attempts to increment under a plain winner, and two negative integer insertion deltas ([#1839](https://github.com/automerge/automerge/issues/1839)). Improvements as well as new failures require review. Both products share core code.
