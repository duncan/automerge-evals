# Compressed changes

```sh
./automerge-eval compressed-changes --adapter rust --seed 42 --json
./automerge-eval compressed-changes --adapter NAME --manifest FILE --profile threshold --seed 42 --json
```

**Do not compare compressor output to judge history.** The `identity` profile (default) accepts a writer returning either type 1 or type 2, checking the complete canonical type-1 bytes. A pass requires reading real type-2 inputs but does not establish compressed writing. `threshold` adds a strict policy on **candidate** exports only: type 2 for a whole canonical chunk longer than 256 bytes, type 1 otherwise. A valid raw-only writer fails that policy, not the format. Both reports record `policy`, the original bounded exports that passed envelope checks under `results[].exports`. Results use separate invocations; don't add their scores.

Require `list-counters@1` and `compressed-list-counter-changes@1`, or `core@1`, `list@1`, `counter@1`, `changes@1` and `conflicts@1` together. Use [protocol 2](protocol.md) and the [list counter model](list-counter-changes.md) without document exchange, redelivery or queued dependencies. Only this checkpoint compares different carriers of the same change; earlier checkpoints retain exact wire comparisons.

## Two representations, one identity

The [binary draft](https://github.com/automerge/automerge-binary-format-spec/blob/e24b3077eaeabf6c7eef0111d0175be0885a898f/src/index.adoc) distinguishes compressed changes from [compressed document columns](compressed-documents.md). For a type-2 change, one raw DEFLATE stream covers the **body** only. The stored length measures that stream. The checksum and full change hash come from type **1**, the shortest unsigned length of the **inflated** body, and the body. No inner change column can carry the document compression bit. A type-2 chunk can be larger than type 1.

The [envelope witness](../runner/compressed-change-witness.js) checks magic, shortest lengths, checksum, exactly one chunk per entry and exact stream consumption. It bounds both stored and canonical totals to 1 MiB, including headers, and allows at most 64 chunks. The suite retains up to 16 KiB per export. An envelope check alone cannot validate the operations, or even establish that the body is a change. Compare every normalized batch against independently predicted complete changes, exactly once in dependency-first order. For each live edit compare the exact delta from previous heads. Check the six observation fields and full export at every cut. Only then deliver the **original bytes**, never the normalized substitutes. A failed check stops that route.

The threshold is a pinned observation of [Rust 0.13.0 storage](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/storage/change.rs#L295-L301) and [its size constant](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/storage/change.rs#L17). It is **strictly greater** than 256, unlike the inclusive per-column document policy. The [Rust adapter](../adapters/rust/src/main.rs) uses `raw_bytes()`; the [JavaScript adapter](../adapters/javascript/main.js) uses `getChangesSince`. Both pinned references emit type 1 on these schedules. Their shared core is not independent validation.

## Schedule and controls

[Eight histories](../runner/compressed-changes.js) × two pinned peers × two candidate roles = **32 routes**. Each route opens three independent processes. A and B remain live while A′ resumes A's actor.

1. A (`writer`, `bb`) receives the generated mixed batch, exports the whole base, authors `next` and exports its delta.
2. B (`reader`, `bc`) imports A's base export, then its actual `next` delta. B authors `last`, returns that delta to A and exports the whole history to A′.
3. A′ (`writer`, `bb`) imports B's full export, authors `fresh` and sends just the new change to both live processes.

The generated mixture reaches the candidate directly as A. As B it gets whatever the peer actually wrote. Small inputs include stored blocks that expand the wire size. The 256- and 257-byte list creations use independent dynamic and fixed Huffman inputs respectively (Python zlib, level 9, raw). `wide-receipt` wraps a nine-way increment in two blocks, the first empty. The other large joins exercise live authorship rather than only receipt.

`size-255`, `size-256`, `size-257` vary the root list key. `live-256` and `live-257` join six concurrent increments with a zero or a two-byte signed operand. `many-heads` increments nine conflicted counters, then retains only the winning assignment on a repeat put. `seeded-N` varies a key beginning with U+FEFF and exercises signed endpoints over seven counter assignments. The digest covers the scheduled inputs and reference revisions, not the writer policy or outputs.
