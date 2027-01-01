# Counter changes

```sh
./automerge-eval counter-changes --adapter rust --seed 42 --json
```

Can an author and a fresh receiver continue a register after an increment over conflicting values? A local view can be wrong even when the change bytes and conflict candidates are right. Judge them separately. This standalone checkpoint uses [protocol 2](protocol.md), `--manifest FILE` for an external adapter and the [exchange process rules](exchange.md). Require `root-counters@1` or `core@1`, `counter@1`, `changes@1` and `conflicts@1` together. Missing capabilities yield `unsupported`, not a pass. An advertised profile is tested on **all** requests below. In particular an API rejection while incrementing a hidden counter fails that route. No exception for a known limitation.

## Model and evidence

One operation per change, root keys only, timestamp zero, no message, explicit actor. Puts use tagged nulls, booleans, signed integers or counters. `inc` takes a canonical decimal string; it is not a put. Integer operands, bases and deltas are signed 32-bit. With at most 64 changes a total is at most 2³⁷ in magnitude, including at intermediate cuts. This tests wider **totals**, not overflow, arbitrary numeric types, documents, lists or patches.

**Invariants:** delivery order respecting dependencies does not affect the join. Each increment is counted once per named counter, even across a diamond. It cannot affect a concurrent replacement or revive a removed assignment. A fresh import must recover the same history, including change hashes, dependencies and assignment identities.

**Pinned observations:** the [model](../runner/counter-model.js) orders assignments by original put counter then actor bytes. A local increment requires some visible counter, not necessarily the winner, and names **all** visible assignments at that key. Add the delta to each named counter and remove each named non-counter. Keep the counter's original ID. Even zero records an increment. Compare repeat puts with the winner's **current typed value** and use the [repeat-put rule](repeat-put.md). A counter and an integer of the same magnitude do not match. Encode a counter put as action 1, tag 8; an increment as action 5, tag 4, with signed LEB128 payloads. Exact author bytes are a pinned compatibility target, not a requirement on all legal encodings. See [Rust 0.13.0](https://github.com/automerge/automerge/tree/5d528e77734afda035495be74805fbf32004ee8f), [JavaScript 3.6.0](https://github.com/automerge/automerge/tree/bc2d09ef52672fc7b1453d249c2995e9345ea381), and the related [counter-candidates](../scenarios/regressions/counter-candidates.json) and [mixed-increment](../scenarios/regressions/mixed-increment.json) regressions with original test references. These products share core code.

## Routes

[Twelve schedules](../runner/counter-changes.js) × two pinned peers × two candidate roles = **48 routes**. A pass requires all 48. A failure does not suppress other routes unless infrastructure fails. The report names `writer` (A and C), `reader` (B), edit deltas and, on failure, the stage. `evidenceSha256` covers scheduled inputs, not observed outputs. The seed varies one schedule's key and signed operands.

1. A (`bb`) and B (`bb00`) start in separate processes, apply the generated base and author their left and right edits. A receives B's actual right changes singly.
2. **Candidate as A:** A authors `next` and exports the exact delta, possibly empty. **Candidate as B:** generate `next` independently against A's cut and apply it to A. There is no authored `next` field in this direction. This tests receipt even when a reference API cannot issue the edit. The same rule applies to both references.
3. B authors `late` **before** seeing left or next, then receives left and next together. A receives late. B authors `last` and returns it to A.
4. Fresh C (`bc`) imports base, right, late, left, next and last in one batch. Its `fresh` edit goes back to both originals. For `null-over-counter` only, a candidate C increments under a winning Boolean; in the receiver route generate this same increment, apply it to C and send it to both originals so the candidate must observe the transition from false to counter −1. The generated edit is not credited as an authored delta.

Apart from the generated inputs above, transfer actual exported changes. After each live edit check the exact delta since prior heads, including an empty delta. After every edit and delivery check state, objects, conflicts, heads, graph, actors and the full export in any dependency-respecting order. No reload before checking live state.

| Schedule | Distinction |
| --- | --- |
| `sum-reset` | 7 + 64 − 65 = 6. Putting counter 6 is a no-op; after a delayed −64, putting 7 creates a new base. |
| `shared-three` | Both branches see two counters and null. Each counter reaches 27; repeating that total removes only the loser. |
| `partial-counters` | Shared +5 reaches both counters; late +2 reaches only one. At the join 6 loses to 17. Putting 6 must replace both. |
| `null-over-counter` | A counter behind null can receive +2. A concurrent Boolean remains until another edit. |
| `overwritten` | Neither delayed increment follows the replacement or reverses its deletion. |
| `revealed` | Deleting a competing Boolean reveals 65, not the initial 1. A prior increment did not promote its base. |
| `vanishing` | +0 removes null while a concurrent repeat put of null removes the counter. No assignment remains at that key. |
| `mixed-zero` | Counter 3 and integer 3 conflict. Zero removes the integer. A later concurrent integer 4 survives. |
| `typed` | Replace a counter totaling 3 by integer 3 and then counter 3. The delayed increment cannot migrate. |
| `delete-both` | `10@bb` beats `9@bb00`; delete both counter assignments. The delayed increment cannot revive either. |
| `wide` | Both signed 32-bit operand endpoints, a total below the minimum and a final 4294967291 above the maximum. |
| `seeded-N` | Signed increments on a key beginning with U+FEFF and containing `/~`. |

JavaScript 3.6.0 as candidate can fail `partial-counters` at the immediate live read ([#1829](https://github.com/automerge/automerge/issues/1829)). The [adapter](../adapters/javascript/main.js) calls `increment` on the visible value, so `null-over-counter` and `vanishing` can fail at the edit itself. These are different outcomes. Neither changes the expected state or counts as a pass. The [list regression](../scenarios/regressions/list-increment-conflict.json) exercises a different, out-of-scope index problem.
