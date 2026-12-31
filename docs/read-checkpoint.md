# Read-only checkpoint

Can a reader recover the same typed assignments and history from either encoding, before it can author a change? This opt-in command has its own schedule and verdicts. It never adds passes to scenario, interoperability or fixture totals.

```sh
./automerge-eval read-checkpoint --adapter candidate --manifest candidate.json --json > checkpoint.json
# Reproduce the inputs at the same evaluator revision with the seed from that report:
./automerge-eval read-checkpoint --adapter candidate --manifest candidate.json --seed 42 --json
```

Use a v2 manifest naming a trusted local executable and version. See the [wire definitions](protocol.md#stateless-reads). The ordinary bundled adapters do not opt in. A hello-only probe checks the version and read capabilities; each scheduled exchange starts another process (`hello`, `reset`, one read, then EOF). The response limits including LF are 64 KiB for hello/reset and 4 MiB for a read, with a 15-second deadline for each response and shutdown. Object member names must be unique after JSON unescaping. No example here is a sandbox for untrusted programs; invoke the adapter directly, not through a wrapper that might leave child processes running.

* Freeze the candidate before drawing a seed. The default draws one random 31-bit seed. The [generator](../runner/read-corpus.js) builds synthetic prefixes at run time. Fixed seeds are for replay, not evidence of a blind run. The runner does not enforce build freezing or hide its source.
* Before any scored exchange, check the pinned writer, step and payload digests and reconstruct all inputs, including [development vectors](../runner/read-vectors.js). Keep the evaluator and candidate revisions alongside the JSON report. It includes the recipe, both input encodings, expected evidence and per-route outcomes. Compare `evidenceSha256` on replay (SHA-256 of the compact UTF-8 `JSON.stringify` of `evidence`). Without `--json` only the summary is printed. Comparisons use the entire reply. A diagnostic larger than 16 KiB is replaced by its UTF-8 JSON byte count and SHA-256, preserving the verdict.
* Exit 0 requires ordinary read success and success on any advertised trace mode. Exit 1 means failure or no ordinary capability (distinguished in `status`); exit 2 means setup or infrastructure error. A version mismatch blocks scoring as an infrastructure error, even after the initial probe. Changing the advertised read capabilities between processes fails the exchange. A missing optional trace remains unsupported. `control-confirmed` means a required refusal, not a successful read. A passing trace cannot rescue failed ordinary reads.

[Protocol v2](protocol.md) allows a partial `hello`, but [scenario eligibility](../runner/schema.js) always starts with `core@1`, including edits. Fixtures add `binary@1` (save/load) and `changes@1` (export/apply). The [fixture runner](../runner/fixtures.js) checks both imports, **each followed by** a write, save/reload and export/reapply. Even the [empty rung](binary-ladder.md) needs a writer. Neither `inspect` nor the stored observations give a full assignment trace.

**A pass covers only the scheduled inputs**, not conformance to the entire profile. The reference decoder enforces the rules below, but there is no candidate test for every rule or resource limit. For example, the shortest-integer controls cover only selected fields, and successful reads at counter 65,535 do not establish support for 512 assignments. The seed varies valid data within one four-change fork/join shape. All refusal controls are fixed and public, not held out.

## First profile: distinct root keys

Start with [empty](../fixtures/atomic-01-empty.json) and [null/bool](../fixtures/atomic-02-null-bool.json). Allow empty history or nonempty changes setting globally distinct root keys to null, false or true. Time zero, absent message and author, no suffix. Uncompressed only. Limits per input: 1 MiB decoded bytes, 16 actors of 1–32 bytes, 64 changes, 512 assignments, positive counters through 65,535, keys of 1–256 UTF-8 bytes without normalization. Larger inputs are outside coverage.

Example in operation order (each row depends only on the preceding row):

| Actor | Sequence | Start | Sets |
| --- | ---: | ---: | --- |
| `bb` | 1 | 1 | `n:null`, `f:false`, `t:true` |
| `00` | 1 | 4 | `c:true`, `b:false` |
| `bb` | 2 | 6 | `a:null` |

The document actor table changes from `[bb]` to `[00, bb]`. Only document indices remap; individual changes have no other-actor references. Document rows sort by UTF-8 key bytes, not assignment order.

## Protocol and scoring

Extend v2 JSON Lines with stateless requests **without `doc`**: `readDocument` takes one saved chunk as lowercase hex; `readBatch` takes an array of individual hex change chunks in dependency order, including `[]`. No sorting or buffering. Start a new process per input, route and mode; check `hello` and version. Supply neither case name, companion bytes nor answers.

* `read-root-bool@1`: return the raw [observation](protocol.md#observation), not capability-filtered `inspect` output. Compare tagged `state` (null differs from absence), empty `objects` and `conflicts`, sorted `heads`, full hash → sorted unique immediate dependencies (`graph`) and hash → actor (`actors`) exactly. Require a closed DAG, identical graph and actor domains and exactly all tips. No renaming or transitive reduction.
* `trace-root-bool@1` additionally requires ordinary read. Repeat with trace enabled: same observation plus each hash's actor, sequence, dependencies, start, maximum, raw signed time, message and suffix bytes, ordered assignments (operation ID, root, key, tag/value, empty predecessors) and complete reproduced uncompressed change chunk. Use canonical decimal strings for integers and lowercase hex for bytes, allowing `""` for empty metadata. Batch bytes could be echoed; matching them does not prove re-encoding. Reproduction from document rows is stronger evidence.

Use a separate schedule and verdicts, not existing fixture statuses. Neither capability implies or requires core or writing. Report routes separately; each level requires both routes and its controls. Absent capability means unsupported. For these requests only, extend the error reply with a required `kind` (`invalid` or `unsupported`) alongside the diagnostic `error` string. Score by `kind`, never by matching diagnostic text; an expected refusal earns no read credit. Unexpected refusal, wrong output, crash, timeout or malformed reply fails. Missing tools or inconsistent reference evidence block scoring as infrastructure errors. Never relabel old passes or add these results to scenario or fixture totals.

## Independent expectations

Use the evaluator revision to pin the reconstruction decoder separately from the reader. `reconstructDocument(hex)` takes one document and `reconstructBatch(hexArray)` takes only the ordered batch. Each returns `{observation, trace}` or throws an error with `kind` set to `invalid` or `unsupported`. These classifications cover the controls below, not arbitrary combinations of faults. The decoder is not a general file validator. Internal errors without a refusal kind block scoring. Empty changes, noncanonical batch dependency lists and document encodings with explicit extra nullable columns or omitted time or insert columns are outside this profile. A compressed column inside a change is invalid, unlike a compressed change chunk, which is outside this profile.

The [integration tests](../tests/read-evidence.test.js) compare the decoder with expectations derived directly from synthetic transactions and validate both wire modes. The generator and decoder share the evaluator’s canonical change encoder; agreement alone cannot rule out a shared encoding error. Retain independent fixture and peer checks. Development vectors are public examples, not held-out evidence. The [format checker](../runner/format.js) alone does not reconstruct change bytes from documents. Verify [writer provenance](../fixtures/reference.json), step and payload digests for reused fixtures. Decode each route alone, assign document rows to changes by actor and counter, restore operation order, reproduce canonical chunks and replay assignments. Compare exact bytes and full SHA-256 identities over type, encoded length and body, not checksum prefixes or supplied heads. Never compare fresh document bytes.

* **Draft:** at [e24b3077eaeabf6c7eef0111d0175be0885a898f](https://github.com/automerge/automerge-binary-format-spec/tree/e24b3077eaeabf6c7eef0111d0175be0885a898f), apply [rules](binary-format.md) `chunk-checksum`, `leb-shortest`, `actor-order`, `key-order`, `head-hash`, `column-order`, `column-unique`, `sequence-complete`, `max-op-increases` and `operation-has-change`. This checkpoint makes shortest integers and rejection of misordered actors mandatory even where the draft uses “should”. Rejecting unowned operations is stricter than the pinned releases. Requiring a supplied head index to match its hash is checkpoint policy; the draft allows readers to omit this validation.
* **Independent invariants:** actor sequences start at one without gaps; each previous change by that actor lies in the transitive dependency closure, not necessarily among direct parents. Start must exceed the largest counter in that closure (zero if empty); gaps allowed. Counters within a change are consecutive through its maximum. Every row belongs exactly once to its actor and interval. Concurrent actors may reuse counters.
* **Canonical change policy:** unique byte-sorted dependencies, empty other-actor table, exactly columns `15 34 42 56 70` (hex, in order: key, false insert, set action, value metadata, zero predecessor count). Omit all others including all-null and empty raw columns. Use maximal repeats of at least two, maximal intervening literal runs and one false boolean run. This is not a universal format rule. Never normalize a noncanonical change before hashing.

## Controls

Pair every negative with a valid near-neighbor. Rebuild lengths, hashes, descendant dependencies, tips, head indices and checksums except the deliberate fault. Require the independent decoder to confirm that sole difference in validity. Test both modes; contradictory bytes require the designated verdict, not a vote among implementations.

* **Invalid:** bad checksum on either route, unowned document row, missing batch dependency, actor resumption on an unrelated branch, or B starting at A's maximum while depending on A. Pair the latter with starts one and several above that maximum. The valid `high-counter` pair uses a gap to reach counters 65,534 and 65,535 in one change.
* **Invalid integers:** overlong encodings of the document actor count (1), batch change sequence (1) or signed change time (0), one per input. Each adds a redundant zero group to the corresponding `original` body.
* **Invalid document references and ordering:** starting from `adjacent`, reverse the actor table and remap both change and operation actor indices so only the order is wrong. Separately, keep the correct head hash but point its optional index at the parent (in bounds). An index may be absent, but if supplied it must identify the matching change.
* **Retag:** flip false to true in a one-assignment standalone change. Accept the repaired chunk with new value and identity. Accept the rebuilt document; reject its checksummed twin retaining only the stale head.
* **Unsupported:** on the batch route only, split a maximal repeated change tag run or encode it as literals. Require explicit unsupported, not normalization. A document cannot distinguish an unreproducible noncanonical change hash from a stale head. On the batch route, also test a valid change with nonzero time and another with a suffix: both are outside this profile and must return unsupported. Accept a valid alternative document encoding (e.g. omitted optional head index) yielding the same canonical changes.
* **Judge tests:** empty-only and always-reject stubs must fail. Corrupt a tag, actor, edge or second tip with trace off; then alter ownership, metadata or reproduced bytes while leaving observations correct. Require failures independently.

The generated schedules exercise independent siblings in both orders, multiple tips, joins, indirect resumption, repeated tags, multi-byte lengths and counters, and keys U+E000 and U+10000 (UTF-8 and UTF-16 sort differently). For each fresh batch prefix, pair a saved document of exactly those changes. Derive state, graph and tips independently from that prefix, adding one expected hash per entry. This tests neither incremental state nor out-of-order buffering. Retain seeds, fixed transactions, revisions, bytes and expectations.

**Later profiles only:** test metadata on both routes with negative and greater-than-2⁵³ times, non-ASCII messages and nonempty suffixes. Separately add other scalars, overwrites, hidden writes and same-key conflicts, including predecessor links, equal-valued candidates by ID and pinned winner identity.
