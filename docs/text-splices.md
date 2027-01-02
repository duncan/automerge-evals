# Scalar text splice exchange

```sh
./automerge-eval text-splices --adapter rust --seed 42
./automerge-eval text-splices --adapter NAME --manifest FILE --seed 42 --json
```

**Can an editor pick the right character when the letters look identical?** Start from `xx`. Replace one `x` with `x` while a second replica deletes the first original letter. Replacing the first letter leaves `xx` at the join; replacing the second leaves `x`. The local text before joining cannot distinguish these edits. Checking the exact authored change can.

## Scope

Require `root-text-splices@1` or the full set `core@1`, `text@1`, `changes@1`, `conflicts@1`. The narrow profile uses protocol 2 `hello`, `reset`, `create`, `apply`, `inspect`, `edit` and `changes`. One handle per process. Import one root collaborative text created by `aa`, with optional initial contents. Each subsequent change represents a single splice. A live edit has exactly one mutation, for example:

```json
{"op":"edit","doc":"a","do":[["splice",["t"],1,2,"e\u0301"]]}
```

Count [Unicode scalars](protocol.md#values-and-edits) in the current text. Start and end must be in bounds. Do not normalize or round to grapheme boundaries. One string scalar per inserted element. This excludes grapheme-written multi-scalar elements, even if they could render the same string. No assignments to existing slots, blocks, marks, nesting, whole-text diffing, multiple mutations per request (see [text groups](text-groups.md)), pending changes or duplicate delivery. This is change exchange, not file persistence. The generated base is reader input, not credit for live text creation.

## Predictions

The [model](../runner/text-model.js) and [schedules](../runner/text-vectors.js) are original to this project. Scalar counting comes from the protocol. Convergence and preservation of untouched history are invariants. The following operation and encoding choices are pinned observations, not universal requirements on editing APIs. See Rust 0.13.0 [splice](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/transaction/inner.rs#L717-L860), [insertion query](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/op_set2/op_set/insert.rs) and [change columns](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/op_set2/change.rs#L186-L266). Rust and the pinned JavaScript build share core ancestry.

- The text object and each inserted scalar have durable operation IDs. Attach the first inserted scalar after the visible scalar preceding the gap, or at the head. Chain each further scalar after the preceding insertion. Order siblings by descending numeric counter, breaking ties by descending actor bytes. Visit descendants even when their anchor is deleted.
- Choose deletion targets from the **pre-edit** view. Encode all insertions first, then one deletion per target from left to right. Each deletion names the insertion as element and sole predecessor. A concurrent insertion into a deleted run can survive. Two concurrent deletions may name the same original.
- Every effective splice is one change. Count every operation, not net growth, to find the next counter. Replacing a scalar with itself is effective. Inserting nothing and deleting nothing emits no change. Use time zero, no message, current heads as dependencies and one sequence increment per effective change.

## Exchange

Run each vector with the candidate on each side against both pinned peers. A and B import the same generated base, including any prefix edits. A authors `left`, B authors `right`. A receives `right` before authoring `next`. B authors `late` **without seeing A's branch**, then receives `left` and `next` together. A receives `late`. B authors `last` and A receives it. A fresh process on A's side imports B's actual full export and resumes A's actor for `fresh`. Return its delta to both live handles. Never author competing changes at the same actor sequence.

At each import, edit and delivery check all six observation fields and a complete export. Optional marks, spans, metadata and conflict values must agree if reported. Empty text contributes no span; nonempty text contributes one unmarked span at the escaped pointer. Check each live delta since the immediately preceding heads, including empty deltas. Require each original change exactly once, dependencies first. Compare [canonical type-1 bytes](compressed-changes.md), not DEFLATE output. Deliver the checked carriers unchanged. Both forms must be readable; no compression policy is required. Exports are bounded to 16 KiB each for this schedule. Earlier byte-exact checkpoints retain their own rules.

The seed and generated inputs are in the JSON report. Its digest covers scheduled inputs and reference revisions, not outcomes. Successful results retain the actual branch deltas and `handover` batch. Replay failures with the same seed and adapter builds. A missing capability is unsupported, never a pass.

## Discriminating cases

Thirty vectors × two peers × two roles = **120 routes**. Twenty-nine histories are fixed. The seed changes one additional history, including its key, insertion content and edit positions.

- `forward-runs` and `backward-runs` both start from `[]`. Each author sees `[cat]` or `[dog]` locally. The first join gives `[dogcat]` for two forward runs and `[dcoagt]` when repeatedly typing at the same index. Contiguous output is not a general requirement on concurrent typing.
- `replaced` and `deleted-then-typed` distinguish one replacement from two separate transactions. `equal-delete-0` and `equal-delete-1` exercise the invisible difference in the opening example. The `equal-greater` and `equal-lesser` pairs also vary the actor tie-break.
- `emptied`, `hidden-anchor` and `overlapping-deletes` keep descendants of invisible elements. `no-ops` leaves two heads intact across empty edits before resuming the actor. `spellings`, `joiners` and `exact-scalars` include combining marks, regional indicators, a joiner, U+FEFF, NUL and literal U+FFFC (not a block).
- `size-256` and `size-257` hit those exact whole canonical chunk sizes both at creation and on a live paste. The longer generated creation uses a deterministic type-2 stored block. The actual paste may arrive in either form.
