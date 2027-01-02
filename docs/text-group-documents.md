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

Reuse all 25 [grouped histories](text-groups.md#cases), each in one delivery order (`right-first`), then add the file cases in [text-group-document-vectors.js](../runner/text-group-document-vectors.js). Each history makes four routes. The seed changes one of them. Of the reused ones, these matter most in a file:

- `erase-x` and `own-survivor` save a letter that was typed and erased in the same group, and still has letters after it.
- `reverse-delete` and `inside-run` save a text that a tidier change would also give. Only the operation IDs tell them apart.
- `all-empty` saves and reopens a text with two heads around groups that write nothing.
- `counter-gap` and `long-input` save imported changes that start far above the one before, or that no list of 16 splices can make.

## Status

Exit 0 requires every route to pass. A failure or a missing capability exits 1. Infrastructure and usage errors exit 2. The report holds the seed, all inputs, the six files of each route and the deltas. A delta that is more than one change, or larger than 4 KiB, is recorded as `null`. Replay a failure with the same seed and builds.

A pass covers these histories of one plain text. Rust and JavaScript share a core, so their agreement is one observation. It doesn't show that refused groups roll back, that an arbitrary file loads, or that groups with formatting work.
