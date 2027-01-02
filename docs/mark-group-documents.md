# Several formatting edits in one change, saved and reopened

```sh
./automerge-eval mark-group-documents --adapter rust --seed 42
./automerge-eval mark-group-documents --adapter NAME --manifest FILE --seed 42 --json
```

**Can a file give back a change whose parts lie out of order, with one of them missing?** In `ab`, bold the `a` with `both`, delete it and type `X`, all in one edit. That change has four operations: 4 begins the mark, 5 ends it, 6 deletes the `a` and 7 inserts the `X`. A saved document lists them in the order of the text, so they come back as 7, 4, 5. The deletion has no row at all, only a mention beside the `a`. A reader has to restore 4, 5, 6, 7. If it puts the deletion last instead, this text stays the same, but the change gets another hash, and later changes that name the original no longer fit.

This checkpoint takes the edits of [mark groups](mark-groups.md) through the files of [text documents](text-documents.md).

## Scope

Offer all six of these together:

- `root-text-mark-read@1`
- `root-text-mark-splices@1`
- `root-text-mark-writes@1`
- `root-text-mark-groups@1`
- `root-text-mark-documents@1`
- `root-text-mark-group-documents@1`

Or offer all of `core@1`, `text@1`, `marks@1`, `spans@1`, `changes@1`, `conflicts@1` and `binary@1`. The general set takes precedence. Groups through changes and [files of single marks](mark-saves.md) do not add up to this, so the first five alone are unsupported, which is never a pass. `root-text-mark-saves@1` is not needed and does not stand in for the sixth.

The limits of [mark groups](mark-groups.md#scope) and [marked documents](mark-documents.md) stay. An `edit` has an ordered, nonempty list of splices, marks and unmarks of one root text. The schedule asks for at most 16 at once, but a file can hold changes made of more. Nothing in a file says how many edits made a change, so a reader can't refuse one on that ground. No blocks, other objects, creation of the text within a group, or edits at past versions.

## Exchange

Use the [six files and nine processes](text-documents.md#six-files-nine-independent-processes) unchanged, with a group in place of each splice. A load gets only the preceding file and an actor. Every file is checked before another process may open it, and must fit in 4 KiB.

The candidate takes each role against both pinned peers. As the reader it writes the left, right, next and fresh groups. As the writer it writes the late and last ones, each after loading a file that the other side saved.

## What is checked

After every import, edit, delivery and load, the text, [marks and spans](mark-read.md#reading-a-cut), graph and full export must match the prediction. Three more checks say what went wrong:

| Check | Basis | Fails at |
| --- | --- | --- |
| **One change or none.** An edit adds exactly one change, or none if no mutation had an effect | The protocol [commits the mutations of an edit together](protocol.md#transport) | `$/delta/length` |
| **The pinned encoding.** That change has the predicted bytes, in [canonical form](compressed-changes.md) | Reference observation | `$/delta/0` |
| **The file.** The save holds those changes and no others | The same [witness](../runner/mark-document-witness.js) as for single marks | stage `ROLE:PROCESS:NAME:witness` |

The count comes before the bytes, so a writer that splits a group fails as such, even if every style is right.

The witness gets the predicted changes, not a history from the adapter that saved. In a file with groups, four things need care:

- **An end names no mark.** It closes the begin whose operation ID is one lower, by the same actor. Several pairs of one change can nest, cross or share a place, so the nearest begin in the file is often the wrong one.
- **A deletion can fall between any two edits of a group.** It has no row, so its ID leaves a gap in the numbers of its change. If it was the last operation, the change table still counts it, and the next edit starts above it.
- **A letter typed, marked and erased in the same group keeps its row.** So does a mark that shows nothing, because all its letters are gone or because a later one covers it. All of these decide where the next letter goes.
- **The limit on the display applies to what was published.** Restoring a change edit by edit can pass through a state too large to report. That is no reason to refuse the file.

A wrong encoding is [not always a visible one](mark-groups.md#what-is-checked), and a pass doesn't say that the result is what the user meant. As there, refused groups are not checked.

## Cases

52 vectors × two peers × two roles = **208 routes**, in one delivery order (`right-first`). The seed changes one vector. Below, **bold** is real formatting.

The first 41 are the [mark group histories](mark-groups.md#cases). In a file, these matter most:

- `delete-marked` is the example above, and `replace-marked` does the same with one splice. There the `X` is bold, and its deletion comes last.
- `mark-unmark` adds two marks that cancel. The file `joined` shows plain `abZ`, yet two letters typed after the `a` from that file alone are bold.
- `erased-mark` and `erased-mark-both` save a letter that nobody else ever saw, with a mark around it. In `joined` only the other author's `Z` lies inside, and it is bold.
- `two-ends` and `same-name` save several ends at one place. The next author types there knowing only the file.
- `erased-slots` starts from a file in which two marks cross over nothing.
- `all-empty` saves and reopens a text around groups that write nothing, at one head and at two.
- `long-input` saves an imported change that no list of 16 edits can make.
- `hidden-budget` saves a change whose second mark goes over the display limit and whose last edit comes back under it.
- `equivalent-names` has two canonically equal names in one change. The file must keep the exact bytes of both.

[Eleven more](../runner/mark-group-document-vectors.js) are there for the files:

- `begin-at-erased` and `begin-at-visible` show the same text and formatting in every file up to `next`. They differ only in whether a mark begins after an erased letter or after the visible `a` before it. Then a delayed `L` arrives, typed after that `a`. It is plain in the first and **bold** in the second.
- `pair-around-erased` and `pair-beside-erased` do the same with a mark around an erased letter, or beside one. The delayed `L` is marked only in the first.
- `crossed-authors`: two authors mark crossing ranges with one name and the same counters, and one of them erases all the text. Four delayed letters arrive, and the order of the two actors decides the value where both marks apply.
- `marks-between-deletes`: changes that start with deletions, have them on both sides of a mark, or hold nothing else. The file `last` shows no text, yet what is typed next is linked.
- `cancelled-erased`: a mark and its removal around a letter that the same group typed and erased. A letter inside both is plain, and one inside the mark alone is bold.
- `unseen-styles`: every file before `fresh` shows a plain `ab`, though every group wrote a change. The `F` typed last is bold and italic, from marks saved in two different files.
- `flag-edge` takes the column of expand flags from 255 to 256 bytes. A writer may compress at that size or leave it plain.
- `full-operations` and `full-changes` reach 512 operations, with 16 edits in every live group, and 64 changes by 16 actors.

## Status

Exit 0 requires every route to pass. A failure or a missing capability exits 1. Infrastructure and usage errors exit 2. The report holds the seed, all inputs, the six files of each route and the deltas. A delta that is more than one change, or larger than 4 KiB, is recorded as `null`. Its digest covers the inputs and the reference revisions, not the files or the outcomes. Replay a failure with the same seed and builds.

A pass covers these histories of one text. Rust and JavaScript share a core, so their agreement is one observation. It doesn't show that refused groups roll back, that an arbitrary file loads, or that an editor asked for the right marks.
