# Compressed document columns

```sh
./automerge-eval compressed-documents --adapter rust --seed 42 --json
```

Select another candidate with `--adapter NAME` and optionally `--manifest FILE`. Require `list-counters@1`, `list-counter-documents@1` and `compressed-list-counter-documents@1` together, or `core@1`, `binary@1`, `list@1`, `counter@1`, `changes@1` and `conflicts@1`. No new wire requests. This is a separate checkpoint: the earlier [list counter document suite](list-counter-documents.md) still checks plain files.

## Read and write are different promises

A type-0 document stores two column directories. Each entry gives the stored length. With bit `0x08` set in its code, the span is a single raw DEFLATE stream ([RFC 1951](https://www.rfc-editor.org/rfc/rfc1951)). Checksum the **stored** document; clear the bit before testing column identity and order. See the [binary draft](https://github.com/automerge/automerge-binary-format-spec/blob/e24b3077eaeabf6c7eef0111d0175be0885a898f/src/index.adoc). This is **not** a type-2 compressed change. The scheduled changes are canonical type 1, under 256 bytes each.

- **Reader:** allow mixed plain and compressed columns, even when compression makes a small column bigger. The [opt-in witness](../runner/read-reconstruction.js) checks exact stream consumption, rejects truncated streams and empty output, and budgets 1 MiB total for the sum of plain and expanded payloads across both directories. Input is separately bounded to 1 MiB. The route evidence cap is 4096 bytes per save. No malformed files are sent to peers.
- **Writer:** this checkpoint specifically tests the [Rust 0.13.0 default threshold](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/storage/columns/raw_column.rs#L62-L63), also observed in JavaScript 3.6.0. The [save default](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/storage/save/document.rs#L22) uses [256 encoded bytes](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/storage/change.rs#L17) per column, inclusive. Only `57` crosses the exact boundary in this suite. `43`, `81` and `83` are checked well above it. No other column reaches it in these saves. The vectors pin which columns this yields at each cut. This is an emission policy, **not** a validity rule. An eligible product writing only plain columns, or retaining compression on tiny columns, fails this checkpoint even if its files interoperate. We never require matching DEFLATE bytes, level, library or whole file.
- **Independent invariants:** recover exact change identities and dependencies, original bases and deltas, assignment and insertion IDs, heads and conflict projections. Continue editing after a fresh load. The [row witness](../runner/register-document-witness.js) uses the same scheduled transactions as for plain files, not the product's exports. It verifies the contents of the expanded columns in addition to checking the compression flags.

## Four fresh processes, three actual files

[Seven histories](../runner/compressed-documents.js) × two pinned peers × two role assignments = **28 routes**. Both roles read, edit and save. Each role gets an independent process at each visit.

1. A (`writer`) imports the base changes or loads the scheduled tiny input. Check the cut and save `base`.
2. B (`reader`) loads `base` as `bb`, authors `next`, saves `next`.
3. A loads `next` as `bc`, authors `last`, saves `last`.
4. B loads `last` and checks the final cut.

Every handoff uses just the preceding file, never an accompanying history. Check observations and full change exports after every load, apply and edit, and the exact change from prior heads after each edit. Retain the live deltas and bounded saves. This checks cross-product reopening, not a candidate reloading its own save. The seed varies one history; the input digest does not cover the outputs.

| History | Distinguishing check |
| --- | --- |
| `tiny-mixed` | A final stored DEFLATE block on column 1 in each directory. Logical order differs from stored numeric order. |
| `tiny-all` | Every nonempty column in both directories compressed, including a single raw value span. Resave plain. |
| `threshold` | Counter 0, fifty five-byte increments and a four-byte increment occupy 255 raw bytes. Adding zero produces 256. Column `57` becomes `5f`. |
| `seeded-N` | Varied wide signed amounts and a key beginning with U+FEFF. Preserve raw values even after deletion. |
| `actor-links` | Twelve counter assignments, alternating increment authors. Compressed successor actors `89` precede plain successor counters `83`. |
| `both-links` | Concurrent increment branches also break up the runs of successor counter deltas. Compress both `81` and `83`. |
| `both-tables` | Twelve layers of five concurrent increments. The dependency column `43` and raw value column `57` both compress. The second live edit reaches change 64. |

The two tiny inputs are constructed directly, including their checksums, and witnessed before use. For the larger histories the first file is a real save, not a runner re-encoding. Compressed output is checked even at the first handoff; a reader-only implementation cannot pass by silently writing plain columns.
