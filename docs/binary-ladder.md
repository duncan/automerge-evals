# Progressive atomic binary ladder

When building an independent Automerge binary encoder and decoder in any language, bundled fixtures can fail for ten reasons at once. These fourteen single-feature fixtures under [scenarios/binary-ladder](../scenarios/binary-ladder) isolate one binary-format layer at a time, each committed with both a Rust-authored document chunk (`payload.document`) and individual change chunks (`payload.changes`).

Each `fixtures run` check verifies:
1. Decoding `payload.document` (`load`) produces exact state, object IDs, heads, change graph and, for the last two rungs, marks or spans.
2. Decoding `payload.changes` (`apply`) produces the exact same observation.
3. Authoring a post-import boolean write (`__post_import: true`), saving (`save`), exporting changes (`changes`), and reloading both preserves all imported change hashes and dependencies. The runner also [decodes the last exported change](change-witness.md) and checks its identity, actor, counters, metadata and assignment against the requested edit.
4. When run with `--oracle rust`, **Rust independently decodes** both the candidate's post-import `save` and `changes` outputs AND a from-scratch candidate encoding of the rung's scenario (both `save` and `changes`), preventing a mutually-consistent encode/decode bug from passing.

> **Prerequisite for rung 1:** Because `fixtures run` always runs the post-import write check, even `atomic-01-empty` requires supporting a root boolean `put`, `save`, `changes`, `load`, and `apply`.

For readers that cannot write yet, see the [read-only checkpoint proposal](read-checkpoint.md). It is not part of `fixtures run`.

## Value column layout in Automerge

Scalar payloads (integers, unsigned integers, IEEE 754 floats, UTF-8 strings, raw bytes, timestamps, and counters) do **not** live in separate per-type length-prefixed columns. Automerge packs them into two shared columns:

- **`0x56` (value metadata)** — RLE column carrying each value's 4-bit type tag and byte length.
- **`0x57` (raw value bytes)** — concatenated payload bytes in op order (no per-entry length prefix inside `0x57`).
- **`0x5f` (compressed raw value bytes)** — `0x57` with the deflate bit (`0x08`) set when the raw value column exceeds Automerge's compression threshold (e.g., 135 compressed bytes inflating to 540 UTF-8 bytes in `atomic-12-compressed`).

## Rungs

| Rung | Fixture ID | Requires | Isolated binary-format layer |
| ---: | --- | --- | --- |
| 1 | `atomic-01-empty` | `core@1, binary@1, changes@1` | Chunk header (`856f4a83`), SHA-256 checksum, 14 B empty type-0 doc, empty change list |
| 2 | `atomic-02-null-bool` | `core@1, binary@1, changes@1` | Single actor table, UTF-8 map keys, `null` and boolean tags in `0x56` |
| 3 | `atomic-03-int` | `core@1, binary@1, changes@1` | Signed SLEB128 in `0x56`/`0x57` across 1-byte (`63`, `-64`) and 2-byte (`64`, `-65`, `127`, `-128`) boundaries |
| 4 | `atomic-04-str-bytes` | `core@1, binary@1, changes@1` | Empty, ASCII and multi-byte UTF-8 strings and raw bytes packed in `0x56`/`0x57` |
| 5 | `atomic-05-timestamp` | `core@1, binary@1, changes@1` | Signed millisecond timestamps (pre-epoch, epoch, post-epoch) packed in `0x56`/`0x57` |
| 6 | `atomic-06-numeric64` | `core@1, numeric64@1, binary@1, changes@1` | ULEB128 `uint64`, little-endian IEEE 754 `f64` (`-0.0`, `1.5`, `+Inf`, subnormal), `Int64` limits in `0x56`/`0x57` |
| 7 | `atomic-07-counter` | `core@1, counter@1, binary@1, changes@1` | `counter` initial value in `0x56`/`0x57`, `inc` action, `pred` group/actor/counter columns |
| 8 | `atomic-08-map-nested` | `core@1, binary@1, changes@1` | Nested `makeMap`, non-root `objActor`/`objCtr`, overwrite and `del`/`succ` columns |
| 9 | `atomic-09-list` | `core@1, list@1, binary@1, changes@1` | `makeList`, RGA `elemId`, `insert` flag column, mid-list insert, element replace and delete |
| 10 | `atomic-10-text` | `core@1, text@1, binary@1, changes@1` | `makeText`, Unicode scalar character-run splice insertion and deletion |
| 11 | `atomic-11-multi-actor` | `core@1, binary@1, changes@1` | Multi-actor table sorting, `deps` group/index columns, `seq` and `maxOp` Lamport clocks |
| 12 | `atomic-12-compressed` | `core@1, text@1, binary@1, changes@1` | Deflate-compressed `0x5f` value column in a type-0 document chunk (540 B UTF-8 → 135 B column / 290 B doc) and 629 B raw change |
| 13 | `atomic-13-marks` | `core@1, text@1, marks@1, binary@1, changes@1` | Mark begin and end operations with the mark name and `expand` columns, `null` as a removal |
| 14 | `atomic-14-blocks` | `core@1, text@1, spans@1, binary@1, changes@1` | `makeMap` inserted as an element of a text sequence |

## Recommended bring-up workflow

Start from a copy of [versions.json](../versions.json) saved as `generated/local.json` with your `"candidate"` adapter added alongside `"rust"` (so `--oracle rust` and `--pair` commands can resolve both adapters).

```sh
# 1. Climb the ladder one rung at a time (decoder + post-import self-check; no Rust build needed)
./automerge-eval fixtures run --manifest generated/local.json --adapter candidate --id atomic-01-empty
./automerge-eval fixtures run --manifest generated/local.json --adapter candidate --id atomic-02-null-bool
# ...through atomic-14-blocks

# 2. Independently validate BOTH decoder and encoder (save + changes) against Rust on every rung
./automerge-eval fixtures run --manifest generated/local.json --adapter candidate --oracle rust --id atomic-01-empty
./automerge-eval fixtures run --manifest generated/local.json --adapter candidate --oracle rust

# 3. Verify type-2 deflate-compressed and out-of-order change chunks
./automerge-eval run --manifest generated/local.json --adapter candidate --id upstream-chunk-variants

# 4. Verify parser hardening against malformed inputs
./automerge-eval run --manifest generated/local.json --adapter candidate --id malformed-binaries
./automerge-eval run --manifest generated/local.json --adapter candidate --id upstream-overlong-leb
./automerge-eval run --manifest generated/local.json --adapter candidate --id reject-unknown-chunk

# 5. Run full bidirectional interop and differential checks against Rust
./automerge-eval run --manifest generated/local.json --adapter candidate --oracle rust
./automerge-eval interop --manifest generated/local.json --pair candidate,rust --oracle rust
./automerge-eval interop --manifest generated/local.json --pair rust,candidate --oracle rust
```
