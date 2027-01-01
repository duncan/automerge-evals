# Read a marked text from a standalone document

```sh
./automerge-eval mark-documents --adapter rust --seed 42 --json
```

A reader gets a real file, not the changes that made it. It must show both the formatting and the exact history **before** receiving another change. Then it must still understand a change that names the recovered operations. There is no local editing or saving requirement for the candidate.

## Admission

Advertise both `root-text-mark-read@1` and `root-text-mark-documents@1`, or the full [mark-read](mark-read.md) capability set plus `binary@1`. The general set takes precedence. The narrow extension adds `load` of a standalone type-0 file with a supplied actor. The same history, display and export limits apply as in `mark-read`. A reader that does not opt in is unsupported. Once opted in, a refusal of a scheduled file is a failure.

## Two cuts per history

Each [mark-read history](mark-read.md#cases) and the additional histories below run with both Rust 0.13.0 and JavaScript 3.6.0 writing the files. The `early` cut saves all but the last scheduled change, then delivers that change. The `full` cut saves the entire history, then delivers a model splice by `dd` inserting `X` at the end. No edits are requested of either process.

1. Start a new pinned writer and apply the scheduled prefix. Check display, heads, graph, full export and empty export since current heads. Obtain one save, at most 4096 bytes. Independently witness its rows against the scheduled history.
2. Apply the model continuation at the writer, check again and verify the export since the saved heads. Wait for clean exit. A failure here is infrastructure, not a verdict against the reader.
3. In a fresh candidate process, load the actual witnessed file with actor `ffff`. Check the same observations and exports before delivering the writer's actual verified delta, without rewrapping it. Check again and request the change since the saved heads.

The report retains the file, delta and final heads on success. The input digest covers the model histories and pinned writer revisions, not the bytes a writer happens to save. Alternate valid compression and physical change order need not produce the same file. Comparison uses the actual canonical changes. Exit 0 requires every route to pass. Failure or unsupported exits 1, infrastructure or usage errors 2.

## What must survive

The [scalar file rules](text-documents.md) still apply. A boundary is a zero-width insertion with action 7, not a scalar or an omitted deletion. The nullable name column `0xa5` distinguishes named begins (even a removal with null value) from unnamed ends. A true bit in `0x94` marks an expanding edge; the pinned writers omit this column if all flags are false. A pair has consecutive operation IDs in one change, not necessarily adjacent rows. Check the order of every insertion, its anchor, metadata, exact UTF-8, expansion flags and successor links, including rows that contribute nothing to display. Reconstruct dependency groups in hash order and count omitted scalar deletions toward change maxima. Both directories may contain compressed columns.

- `only-boundaries` goes from empty text to an empty marked range with an empty string value.
- `hidden-rows` deletes all 253 scalars inside a mark, then unmarks the empty range. The final continuation reaches 512 operations.
- `many-pairs` reaches 64 changes after continuation. Repeated begins and ends share anchors.
- `name-248` and `name-249` put the encoded name column at 255 and 256 bytes. `value-254` and `value-255` do the same for the raw value column, including one byte of scalar text. Both pinned writers start compressing each column at 256 bytes. That policy isn't a requirement on input.
- `dead-tail` delivers a mark whose end follows a deleted final letter; `flags-late` adds expanding edges after a save with none.
- `late-into-erased` deletes both marked letters. The early file shows empty text, yet a delayed `R` inserted after the first deleted letter must be bold. Dropping either the hidden mark or its anchor can give the wrong answer.
