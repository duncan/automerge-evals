# Several splices in one change, saved and reopened

```sh
./automerge-eval text-group-documents --adapter rust --seed 42
./automerge-eval text-group-documents --adapter NAME --manifest FILE --seed 42 --json
```

**Can a file give back a change with its deletions in the right places?** A saved document has a row for each letter but none for a deletion. The deletion's operation ID is only listed beside the letter that it removed. If an edit types `x`, erases it and types `y`, a reader has to put that deletion back between the two letters. If it writes the deletion last instead, the text is still right, but the change has another hash, and later changes no longer fit it. This checkpoint takes the edits of [text groups](text-groups.md) through the files of [text documents](text-documents.md).

## Scope

Offer `root-text-splices@1`, `root-text-groups@1`, `root-text-documents@1` and `root-text-group-documents@1` together, or all of `core@1`, `text@1`, `binary@1`, `changes@1` and `conflicts@1`. The general set takes precedence. Groups through changes and files of single splices do not add up to this, so the first three alone are unsupported, which is never a pass.

Both narrow profiles keep their limits: one unmarked root text, and one `edit` with an ordered, nonempty list of splices of it. The schedule asks for at most 16 splices at once, but a file can hold changes made of more. Nothing in a file says how many splices made a change, so a reader can't refuse one on that ground. No marks, other objects, creation of the text within a group, or edits at past versions.

## Exchange

Use the [six files and nine processes](text-documents.md#six-files-nine-independent-processes) unchanged, with a group in place of each splice. A load gets only the preceding file and an actor. Every file is checked before another process may open it, and must fit in 4 KiB.

The candidate takes each role against both pinned peers. As the reader it writes the left, right, next and fresh groups. As the writer it writes the late and last ones, each after loading a file that the other side saved.

## What is checked

After every import, edit, delivery and load, the observation and the full export must match the prediction. Three more checks say what went wrong:

| Check | Basis | Fails at |
| --- | --- | --- |
| **One change or none.** An edit adds exactly one change, or none if no splice had an effect | The protocol [commits the mutations of an edit together](protocol.md#transport) | `$/delta/length` |
| **The pinned encoding.** That change has the predicted bytes, in [canonical form](compressed-changes.md) | Reference observation | `$/delta/0` |
| **The file.** The save holds those changes and no others | The same [witness](../runner/text-document-witness.js) as for single splices | stage `ROLE:PROCESS:NAME:witness` |

As in text groups, the count comes before the bytes, so a writer that splits a group fails as such.

The witness gets the predicted changes, not a history from the adapter that saved. In a file with groups, two things need care:

- A letter typed and erased in the same group **keeps its row**, and its own change is listed as having deleted it.
- The last operation of a change can be a deletion, so the greatest counter in the change table can be higher than that of any row it wrote. The next edit starts above it.

A wrong encoding is [not always lost data](text-groups.md#what-is-checked). As there, refused groups are not checked.

## Cases

35 vectors × two peers × two roles = **140 routes**, in one delivery order (`right-first`). The seed changes one vector.

The first 25 are the [grouped histories](text-groups.md#cases) of text groups. In a file, these matter most:

- `erase-x` saves a change with a deletion between two insertions, as in the question above.
- `own-survivor` saves a letter that was typed and erased in the same group, while the next letter still follows it.
- `reverse-delete` and `inside-run` save a text that a tidier change would also give. Only the operation IDs tell them apart.
- `all-empty` saves and reopens a text around groups that write nothing, at one head and at two.
- `long-input` saves an imported change that no list of 16 splices can make.

[Ten more](../runner/text-group-document-vectors.js) are there for the files:

- `hidden-family` and `hidden-sibling` show the same text in each of the first four files: `[x]` in `base` and `right`, `[b]` in `joined` and `[b].!` in `next`. They also delete the same letters. They differ only in which erased letter `b` follows. When `late` arrives after `next` is loaded, one shows `[Bb].!` and the other `[bB].!`. The edit that follows gives `[Bbc` and `[bBc` in `last`. A file that lost the link would look fine until `late`.
- `shared-deletes`: twelve concurrent groups delete the same two letters, in two orders. Beside each letter, the deletions go by operation ID.
- `hidden-starts`: one imported change starts with 18 deletions, and the next has nothing else. Deletions have no rows, so the first row of a change does not say where it starts. Both also start far above the change before, so that change does not say either.
- `deletes-only`: one author never types, so no file has a row with its ID.
- `text-edge` and `deletion-edge` take a column from 255 to 256 bytes, the letters in one and the counters of deletions in the other. A writer may compress at that size or leave it plain.
- `full-rows`, `full-operations` and `full-changes` reach 512 rows without a deletion, 512 operations of which half are deletions, and 64 changes by 16 actors.

The highest counter is a little over 60,000, and the witness accepts none above 65,535. Larger counters are not covered.

## Status

Exit 0 requires every route to pass. A failure or a missing capability exits 1. Infrastructure and usage errors exit 2. The report holds the seed, all inputs, the six files of each route and the deltas. A delta that is more than one change, or larger than 4 KiB, is recorded as `null`. Replay a failure with the same seed and builds.

A pass covers these histories of one plain text. Rust and JavaScript share a core, so their agreement is one observation. It doesn't show that refused groups roll back, that an arbitrary file loads, or that [groups with formatting](mark-group-documents.md) work.
