# Reopening unmarked text

```sh
./automerge-eval text-documents --adapter rust --seed 42
./automerge-eval text-documents --adapter NAME --manifest FILE --seed 42 --json
```

Can a file with **no visible letters** still anchor a later edit to a deleted character? `text-documents` extends [scalar splice exchange](text-splices.md) to standalone type-0 documents. Require both `root-text-splices@1` and `root-text-documents@1`, or `core@1`, `text@1`, `binary@1`, `changes@1` and `conflicts@1` together. No marks, blocks, multi-scalar elements or general multi-mutation editing (see [text group documents](text-group-documents.md)).

## Six files, nine independent processes

Run each of [37 histories](../runner/text-documents.js) with the candidate in each role against Rust and JavaScript: **148 routes**. One delivery order (`right-first`). A is `writer` and B is `reader` in the report; both write and read files. Each numbered step starts a new process, resets it and checks its capabilities. A load receives only the exact preceding save named below and an actor, never a companion history.

1. A imports the generated creation and any prefix changes. Check and save `base`.
2. B loads `base` as the left actor, authors `left` edits and retains their actual deltas.
3. B separately loads `base` as the right actor, authors `right` edits and saves `right`.
4. A loads `right` as the right actor, authors `late` without seeing the left edits, and retains its delta.
5. A separately loads `right`, receives the left deltas and saves `joined`.
6. B loads `joined` as the left actor, authors `next` and saves `next`.
7. A loads `next` as the right actor, receives `late`, authors `last` and saves `last`.
8. B loads `last` as the left actor, authors `fresh` and saves `fresh`.
9. A loads `fresh` and checks the complete history again.

After **every** import, edit, delivery and reopen compare the observation and complete canonical change set, once each in dependency order. Also check every authored delta from the previous heads. Empty splices emit nothing. Only generated inputs are exempt from live authorship. Preserve actual change carriers on delivery and verify [compressed change identity](compressed-changes.md). Other document checkpoints retain their own strict byte rules. Every save is limited to 4 KiB in this suite. Verify it before allowing it to reach any new process. The JSON report contains the six actual saves, live deltas (recorded as `null` above 4 KiB but still checked and delivered) and the schedule's seed and input digest.

## What a file must prove

The [witness](../runner/text-document-witness.js) compares to **trusted predicted transactions**, not a history supplied by the saving adapter. It is not a general decoder. Check the actor table, sequences, final operation counters, dependency indices in original hash order, tips and optional head indices. A different valid topological order of change rows is allowed. The last operation of a change need not be its first or have a stored row.

Read the root creation and every insertion, including deleted ones. An independent traversal predicts physical order from the original anchors. Check operation IDs, targets, insert flags, actions, string tags, exact raw UTF-8 and ordered successor groups. A deletion has no separate row. Its ID occurs on the insertion it names. Two concurrent deletions can therefore share one target. Check all links and original values, even for an empty visible string. Accept plain or [compressed columns](compressed-documents.md); this checkpoint does not prescribe when to compress or require identical new file bytes.

The binary layout follows the [format draft](https://github.com/automerge/automerge-binary-format-spec/blob/e24b3077eaeabf6c7eef0111d0175be0885a898f/src/index.adoc). Canonical changes, physical order and dependency reconstruction are pinned expectations; see the Rust 0.13.0 [change collector](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/op_set2/change/collector.rs). Rust and JavaScript share a core lineage. Their agreement cannot replace the witness or the subsequent edits.

## Distinguishing cases

Use the 30 scalar splice schedules plus seven original cases:

- `bare`: only the root text exists. A later empty string still contains invisible insertion rows.
- `column-edge`: 63 four-byte letters and `abc` give 255 raw bytes. `right` adds one byte. `joined` removes the first letter but not its four bytes in storage.
- `many-deletes`: twelve actors concurrently delete the same two letters, leaving two groups of twelve successors. A later edit joins the heads.
- `tombstone-family`: `late` adds `R` to a deleted `b` after a reopen. It belongs between two surviving children, not immediately after the nearest visible predecessor. `tombstone-tail` checks the end of a deleted run.
- `shared-crossing`: two actors delete overlapping runs of 127 and 126 letters. The successor columns reach the compression threshold before the text column.
- `full-history`: 254 operations at creation and 253 deletions produce a visibly empty `joined` file. `late` attaches to its deleted final scalar. The final history reaches 512 operations, counting inferred deletions.
