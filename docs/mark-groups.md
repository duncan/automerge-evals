# Several formatting edits in one change

```sh
./automerge-eval mark-groups --adapter rust --seed 42
./automerge-eval mark-groups --adapter NAME --manifest FILE --seed 42 --json
```

**If you bold a letter and take it back in one edit, did anything happen?** Start from `ab`. Actor `bb` marks `a` bold with `after`, then unmarks it with `none`. Everyone sees plain `ab`, before and after. Now `dd` types `X` after the `a`, and the `X` is **bold**. The unmark ends at the letter, but the bold reaches past it. A writer that drops the pair because nothing changed gives a plain `X`. The difference appears one keystroke later, in someone else's document.

## Scope

Offer `root-text-mark-read@1`, `root-text-mark-splices@1`, `root-text-mark-writes@1` and `root-text-mark-groups@1` together, or all of `core@1`, `text@1`, `marks@1`, `spans@1`, `changes@1` and `conflicts@1`. The general set takes precedence. Single marks and [groups of plain splices](text-groups.md) don't add up to this, so the first three alone are unsupported, which is never a pass. `root-text-mark-groups@1` adds one thing to [mark writes](mark-writes.md#contract): `edit` takes an ordered, nonempty list of splices, marks and unmarks of the same root text.

```json
{"op":"edit","doc":"a","do":[["mark",["t"],0,1,"bold",{"bool":true},"after"],["unmark",["t"],0,1,"bold","none"]]}
```

The schedule asks for 1 to 16 mutations at once. That bounds the test, not the format. A change doesn't say how many requests made it, so a reader can't apply the limit to what it receives, and the imported base may hold a longer group. Limit what you write by mutations and what you read by operations.

A received change can now hold any mix of insertions, deletions and mark boundaries. Each begin is still followed at once by its end. Each row refers to the text as the rows before it leave it.

The [history limits](mark-read.md#profile) stay. So does the limit on the display, which applies **only where a change is published**. A group may pass through a state too large to report, as long as its result fits. Time is zero and there is no message. Not covered: creating the text in a group, blocks, files, other objects, edits at past versions, or choosing formatting for the user.

## What is checked

Each group gets the checks of a single mark, after every edit and delivery. Two of them matter most here, and the path in `error` says which one failed.

| Check | Basis | Fails at |
| --- | --- | --- |
| **One change or none.** The export since the heads before the edit has exactly one change, or none if no mutation had an effect | The protocol [commits the mutations of an edit together](protocol.md#transport) | `$/delta/length` |
| **The pinned encoding.** That change has the predicted bytes, in [canonical form](compressed-changes.md) | Reference observation | `$/delta/0` |

Then the text, [marks and spans](mark-read.md#reading-a-cut), graph and full export must match, with every earlier change untouched. Splitting a group keeps every style as it was, so only the first check names that fault.

A difference in encoding is not always a visible one. This checkpoint asks whether a writer matches the deployed ones, not whether another choice could also converge. It also doesn't ask whether the result is what the user meant. Where concurrent marks leave [no good gap](mark-splices.md#pinned-behavior), the pinned behavior is predicted as it is, without correction.

**Refusals are not checked.** Every request here is valid. Test in your own implementation that a group with a bad last mutation leaves no trace: the next edit must write the same bytes as if that group had never been sent. That includes a mark whose begin is written before its end is found to be out of range.

## Predictions

The [model](../runner/mark-model.js) and [vectors](../runner/mark-group-vectors.js) are original to this project. The model predicts each change before a product is asked. These rules describe [Rust 0.13.0](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/transaction/inner.rs) and [JavaScript 3.6.0](https://github.com/automerge/automerge/tree/bc2d09ef52672fc7b1453d249c2995e9345ea381), which share a core, so their agreement is one observation.

- **Each mutation sees the ones before it:** the text, the deletions and the new boundaries. Apply the [gap rule](mark-splices.md#pinned-behavior) to that state, never to the text before the group. In `ab`, bold `b` with `before` and then type `X` at 1. The `X` follows the new begin and is bold.
- **Number the operations straight through,** in the order of the mutations. Do not sort marks after splices, join equal neighbors, or drop a mark that a later one covers.
- **A mutation with no effect writes nothing.** That means an empty splice, or a mark on an empty range that expands at neither edge. If a group has nothing else, there is no change, and the heads, sequence number and next operation ID stay put. A mark and an unmark that cancel on screen are not such a case.
- **An emptied mark no longer attracts text.** Bold `a` with `both` and replace it with `X` in one splice: the `X` is bold. Delete the `a` first and then type `X`, and it is plain. Nobody sees the empty state between, but it decides the style.

## Exchange

Use the [text splice schedule](text-splices.md#exchange) unchanged, with a group in place of each splice. Both sides write groups, in both roles, against both pinned peers, and each receives actual exported bytes. One branch arrives late, and a fresh process resumes the first actor from the other side's full export. The runner wraps each initial change over 256 bytes in type 2.

## Cases

41 vectors × two peers × two roles = **164 routes**. The seed changes one of them. Below, *shows* means before the other branch arrives and **bold** is real formatting.

- **Order within the group.** `mark-type` and `type-mark` make the same two edits in either order. The first shows a**Xb** and the second aX**b**.
- **Deletions first or last.** `delete-link` and `link-delete` both show `ac` with a linked `c`. The other side typed `X` beside the deleted `b`. The join links `Xc` in the first and only `c` in the second.
- **New boundaries steer later ones.** In `two-ends` a letter is linked with `none` and then made bold with `after`. Text typed after it is bold without the link. Resolved against the old text, both ends would follow the letter, and no such place would exist.
- **Marks that cancel or cover.** `mark-unmark` is the opening example. `same-name` paints letters red and then blue with each pair of settings that matters. All are blue, but the next letter at the edge can be red. `adjacent` has two equal marks that look like one until someone types between them. `repeated` and `unseen` write changes that alter nothing in sight.
- **Emptied marks.** `replace-marked` keeps the bold and `delete-marked` loses it. In `emptied` the new letter follows the end of a mark whose text is gone. Only the join or the bytes show where it went.
- **Text nobody saw.** `erased-mark` and `erased-mark-both` type a letter, mark it and erase it. A letter typed there by the other side still ends up between the two boundaries and is bold.
- **No effect.** `all-empty` has such groups at one head and at two, and `empty-marks` has such edits among real ones. `aliases` holds groups that write the same change as a single edit, so they say nothing about order.
- **Concurrent intent.** `clear-first`, `clear-last`, `link-against-bold` and `bold-against-link` pin what is written and shown when two authors disagree. They do not say who should win.
- **Limits.** `hidden-budget` reaches 131,400 of 131,072 display bytes after its second mark and 130,816 once its last edit erases a letter. It must be accepted. `long-input` has one base change made by 20 edits, and every live group of `sixteen` has 16. `size-256` and `size-257` have a live group of exactly that many canonical bytes.
- **Exact text and IDs.** `astral`, `graphemes`, `counter-9-10` and `actor-prefix` cover scalar positions and ID order. `equivalent-names` puts two canonically equal names on the same letters in one change. A binding that returns marks in a dictionary may lose one. That is a failure to report, not a case to skip.

## Status

Exit 0 requires every route to pass. A failure or a missing capability exits 1. Infrastructure and usage errors exit 2. The report holds the seed and all inputs. Its digest covers those and the reference revisions, not the outcomes. Replay a failure with the same seed and builds.

A pass covers these histories of one text. It doesn't show that refused groups roll back, that these groups [survive a save](mark-group-documents.md), or that an editor asked for the right marks.
