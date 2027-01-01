# Counter documents

```sh
./automerge-eval counter-documents --adapter rust --seed 42 --json
```

Does a standalone save preserve the original counter assignments, every increment and the links between them? A computed total is insufficient. A concurrent replacement can make an increment irrelevant to today's value without removing it from the history.

Require `root-counters@1` **and** `root-counter-documents@1`, or `core@1`, `binary@1`, `changes@1`, `conflicts@1` and `counter@1` together. See [protocol 2](protocol.md), [exchange process rules](exchange.md) and [counter changes](counter-changes.md) for the model, limits, source revisions and known binding differences. Use `--manifest FILE` for another adapter. Missing capabilities give `unsupported`, not a pass. This is a standalone checkpoint, not part of the scenario totals.

## Six processes, five saves

[Schedules](../runner/counter-documents.js): 15 histories × both initial branch orders × Rust and JavaScript references × both product roles = **120 routes**. All must pass. A is `writer` and B is `reader` in the report, but both save and load. Each step starts a new process. A load receives only the previous file and the actor, never an accompanying change batch.

1. A applies the generated base and first branch, then saves `prefix`.
2. B loads `prefix`, receives the missing branch one change at a time and saves `joined`. Switching order changes delivery, not who made each change.
3. A loads `joined` and, as candidate, resumes `bb` to author `next`. When A is the reference, generate `next` independently and deliver it instead. Save `next` even for a redundant request.
4. B loads `next` as the right actor. Deliver a generated `late` edit from **only the right branch**. Check the merged cut before authoring `last` on B and saving `last`.
5. A loads `last` as `bc`, authors `fresh` and saves `fresh`. As in the change checkpoint, when A is the reference in `null-over-counter`, deliver a generated increment instead. Generated steps use a neutral load actor (`ff`), not the author.
6. B loads `fresh` and checks the result. In particular a candidate B can read the transition from false to counter −1 even if its own API cannot increment a hidden counter.

The [route checker](../runner/document-route.js) compares all six observation fields and exact dependency-first exports after each load, delivery and edit. Each live edit also has to produce the exact delta since prior heads, including no change. Generated steps are not credited as live edits. The report keeps the five saves and the authored deltas, each bounded to 8192 hex characters; `evidenceSha256` covers scheduled inputs, not observations. It does not archive a transcript. Capability claims are tested on the full schedule. An edit rejection and a wrong live read both fail, at distinct stages. Neither is excused by a later successful load.

## What must survive

Use the twelve [change histories](counter-changes.md) plus three more:

- `interleaved`: two canonically equivalent but byte-distinct keys. Original counter 64 has successors at 9 and 10; the second key also has conflicting assignments. Signed payload lengths and row order matter independently of change order.
- `many-successors`: one actor puts −57 and adds 1 in each of 57 changes. The last file has 64 changes. The put has 63 successors including the final delete. Bounding a counter's successors by the number of actors would reject a valid file.
- `no-raw`: a Boolean and a delete, with no numeric values in the first two saves. A later put and increment require the raw column, even after deleting the counter.

**Independent checks:** the [document witness](../runner/register-document-witness.js) compares each actual save with trusted scheduled transactions, not the export of the process being judged. Require the same history, hashes, dependencies, heads, row identities and successor edges. A fresh peer must also recover the canonical changes from that file. No equality requirement on document bytes.

**Pinned layout:** one uncompressed type-0 document. Keep all puts and increments, including zero and increments of removed values. Omit delete rows but retain their IDs as successors. Sort by exact UTF-8 key then numeric operation counter and actor bytes. Preserve the original base (action 1, type 8), integer assignment (1, type 4) or increment (5, type 4). Column `0x57` concatenates the shortest signed LEB128 payloads in row order, sliced by the lengths in `0x56`; omit it when empty. Require successors in ascending operation ID order within each group. An increment can be a successor of several assignments without overwriting the counters. The links identify which increments affect which bases. These profile restrictions are not general binary validity rules. No compression, incremental saves, list counters, overflow or patch assertions.
