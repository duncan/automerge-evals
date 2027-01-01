# Type in existing formatting

```sh
./automerge-eval mark-splices --adapter rust --seed 42 --json
```

This tests **which operation a plain splice writes**, not what a formatting-aware editor should request. A reader that can show a mark need not know which side of its boundary to type on. Two writers can show the same text today but leave different marks on tomorrow's insertion. The checkpoint compares both observations and exact canonical changes.

## Admission

Offer `root-text-mark-read@1` and `root-text-mark-splices@1`, or all of `core@1`, `text@1`, `marks@1`, `spans@1`, `changes@1` and `conflicts@1`. The general set takes precedence. Support the [marked reader](mark-read.md) plus `edit` containing one in-bounds [scalar splice](text-splices.md) per request. Keep the same history, projection and export limits. No mark or unmark request, document I/O, block, explicit formatting argument or multi-splice transaction is required. Missing support is unsupported, not a pass.

## Pinned behavior

Use the original visible positions, counting Unicode scalars. Start with the preceding visible scalar or the head. Look through the intervening slots up to the next visible scalar, passing deleted letters. An expanding begin or a non-expanding end becomes a possible anchor. At an end whose matching begin is still a candidate, discard that begin and all candidates since it, without adding the end. Choose the last candidate left, or the initial position if none remain. A null mark can still influence the gap. Chain inserted scalars first, then delete the original visible scalars in order. A validated empty splice creates no change. Replacing a letter with itself is not empty.

This predicts the anchors of [Rust 0.13.0](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/op_set2/op_set/insert.rs#L62-L94) and [JavaScript 3.6.0](https://github.com/automerge/automerge/tree/bc2d09ef52672fc7b1453d249c2995e9345ea381), which share a core. It is not a general validity rule for incoming changes. When an expanding bold end sorts before a non-expanding link end, the available gaps can be inside both, inside the link only, or outside both. A writer matching the pinned plain splice may leave the new letter plain. That is not a pass on editing intent. The existing [concurrent start](../scenarios/rich-text/mark-concurrent-start.json) and [end](../scenarios/rich-text/mark-concurrent-end.json) assertions remain independent and unchanged.

## Exchange

Use the [text splice schedule](text-splices.md) in both roles against both pinned peers. Import a model history including its actual mark pairs. The runner wraps each initial change over 256 bytes in type 2. Both writers edit the same base independently. After the first join, one side writes again while the other still has an unseen edit. Deliver the missing changes, then import a verified complete export into a fresh process and resume the first actor. The resumed delta returns to both originals.

Check each live edit's delta from the preceding heads, the full export after every cut, the complete graph and the [two formatting views](mark-read.md#reading-a-cut). Preserve actual carriers in transit; check their canonical identities before forwarding. Exit 0 requires every route to pass. Failure or unsupported exits 1; infrastructure or usage errors exit 2. The report digest covers the scheduled inputs and pinned revisions, not a claim about user intent.

## What a matching display can miss

There are 40 fixed histories and one generated from the seed, for 164 routes. In `crossed-twice` the fresh writer sees `12` with two emptied marks between the digits. The four boundaries in order are begin `p`, begin `q`, end `p`, end `q`. Both begins expand. Closing `p` removes both candidates. Now the end of `q` counts on its own. Attach `F` to that end (`10@aa`), not to `1` (`2@aa`). Both choices show plain `1F2`, but only one writes the pinned change.

`ends-after-first` and `ends-none-first` exchange the authors of the same two concurrent marks. In both, the fresh writer sees plain `Dx` and types `F` between the letters. Only the second gets a bold `F`. `expired-linked` checks the behavior reported in [#1650](https://github.com/automerge/automerge/issues/1650): a letter can reappear in bold after the original marked text is gone. These are predictions of a plain splice, not a recommendation for editor behavior.
