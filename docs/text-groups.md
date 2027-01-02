# Several splices in one change

```sh
./automerge-eval text-groups --adapter rust --seed 42
./automerge-eval text-groups --adapter NAME --manifest FILE --seed 42 --json
```

**Can an editor tidy up before it commits?** Start from `ab`. Actor `bb` types `x` between the letters, then replaces it with `y`, all in one edit. It shows `ayb`, and nobody else ever saw the `x`. Meanwhile actor `cc` types `z` at the same place. Its actor ID sorts later, breaking a tie in its favor. If the `x` stays in the change, the join is `ayzb`. If the writer keeps only the `y`, the join is `azyb`. The erased letter used up an operation ID, and that decides the order.

## Scope

Offer `root-text-splices@1` and `root-text-groups@1` together, or all of `core@1`, `text@1`, `changes@1` and `conflicts@1`. The general set takes precedence. Single splices alone are unsupported, which is never a pass. `root-text-groups@1` adds one thing to the [scalar splice profile](text-splices.md#scope): `edit` takes an ordered, nonempty list of splices of the same root text.

```json
{"op":"edit","doc":"a","do":[["splice",["t"],1,0,"x"],["splice",["t"],1,1,"y"]]}
```

The schedule asks for at most 16 splices at once. That bounds the test. It is not a rule of the format, and a reader can't apply it to a change it receives: typing `a` and then `b` writes the same bytes as typing `ab`. Limit what you write by splices and what you read by operations.

Everything else stays as in the splice profile, including time zero, no message and the import of one generated text. The imported changes can hold groups too, one of them longer than 16 splices. No marks, files, creation of the text within a group, other objects, or edits at past versions.

## What is checked

Each group gets the checks that a single splice gets, after every edit and delivery. Two of them matter most here. The path in `error` says which one failed.

| Check | Basis | Fails at |
| --- | --- | --- |
| **One change or none.** The export since the heads before the edit has exactly one change, or none if no splice had an effect | The protocol [commits the mutations of an edit together](protocol.md#transport) | `$/delta/length` |
| **The pinned encoding.** That change has the predicted bytes, in [canonical form](compressed-changes.md) | Reference observation | `$/delta/0` |

The first runs before the second, so a writer that splits a group fails as such. Right bytes also mean the right actor, sequence number, dependencies and first operation. Then the observation and the full export must match, with every earlier change untouched.

A difference in encoding is **not always lost data**. Some wrong changes show the same text after every join, and only their bytes give them away. Another implementation could choose other operations and still converge. This checkpoint asks whether a writer matches the deployed ones.

**Refusals are not checked.** Every request here is valid. If the third splice of a group is out of range, the first two should leave no trace, but a pass says nothing about that. Test it in your own implementation: after a refused group, the next edit must write the same bytes as if the group had never been sent.

## Predictions

The [model](../runner/text-group-model.js) and [vectors](../runner/text-group-vectors.js) are original to this project. The model predicts each change before a product is asked. These rules describe [Rust 0.13.0](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/transaction/inner.rs) and [JavaScript 3.6.0](https://github.com/automerge/automerge/tree/bc2d09ef52672fc7b1453d249c2995e9345ea381), which share a core, so their agreement is one observation.

- **Each splice sees the ones before it.** Take its positions, the letter it follows and the letters it deletes from the text at that point, never from the text before the group. Within a splice, insertions still come before deletions.
- **Number the operations straight through,** starting one above the greatest counter in the history. Keep them in the order of the splices. Do not sort, merge or drop any, not even a letter typed and erased in the same group.
- **An empty splice writes nothing.** A group of only empty splices leaves the heads, the sequence number and the next operation ID alone. A group that types and erases is different: the text is unchanged, but there is a change.

## Exchange

Use the [text splice schedule](text-splices.md#exchange) unchanged, with a group in place of each splice. Both sides write groups, in both roles, against both pinned peers. Each receives actual exported bytes. One branch arrives late, and a fresh process resumes the first actor from the other side's full export. Later groups start above the **last** operation of earlier ones, so a writer that counts from the first operation fails at its next edit.

## Cases

25 vectors × two peers × two roles = **100 routes**. The seed changes one of them.

- `direct-y`, `replace-x` and `erase-x` all show `ayb`. When `z` arrives, the first gives `azyb` and the other two `ayzb`.
- `own-survivor` types `ab` and erases the `a`. The `b` still hangs from it, so the join is `[Bb]`. Attaching the `b` to the bracket instead gives `[bB]`.
- `concurrent-delete` has both writers type after an `x` that both then delete. A reader must accept the second change although the letter it names is already gone. The join is `[C!A]`.
- `live-positions` and `grow-and-shrink` use positions that make sense only after the splices before them.
- `delete-type` separates deleting and then typing from one replacement. `disjoint` has edits that are not one replacement of everything between them.
- `reverse-delete` and `inside-run` can be told from a tidier change **by their bytes alone**. No text shows it.
- `all-empty` has groups of empty splices, at one head and at two. `net-nothing` leaves the text as it was but still writes changes.
- `aliases` holds groups that write the same change as a single splice. They catch a writer that splits groups, but nothing about the order or the erased letters.
- `counter-gap`, `two-heads` and `long-input` put those features in the imported base. `size-256` and `size-257` put a group of exactly that many canonical bytes in the base, always as type 2, and another in a live edit. The pinned Rust and JavaScript adapters export type 1 at both sizes; a candidate may export either.

## Status

Exit 0 requires every route to pass. A failure or a missing capability exits 1. Infrastructure and usage errors exit 2. The report holds the seed and all inputs. Its digest covers those and the reference revisions, not the outcomes. Replay a failure with the same seed and builds.

A pass covers these histories of one plain text. It doesn't show that refused groups roll back, that groups [survive a save](text-group-documents.md), or that [groups with formatting](mark-groups.md) work.
