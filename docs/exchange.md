# A bounded change exchange

Can an implementation preserve imported history, write a new change and accept the changes that peers return? This separate checkpoint exercises a small linear schedule, not general editing, sync, fixture coverage or the regular scenario judge. It requires the locked JavaScript adapter and built Rust adapter from [the default manifest](../versions.json), even if a separate manifest supplies the candidate.

```sh
./automerge-eval exchange --adapter rust --seed 42
./automerge-eval exchange --adapter javascript --seed 42
./automerge-eval exchange --adapter NAME --manifest FILE --json > exchange.json
```

Use the first two as reference controls. Run the third after freezing a candidate, with a new output path. Without a seed the runner chooses a nonnegative 31-bit seed. Keep that report, evaluator and product revisions, exact commands and binary identities. Repeat with `--seed N` and the same builds to reproduce a schedule. Compare `evidenceSha256` only at the same evaluator revision: it covers expected inputs and traces, not actual saved bytes, executable identities or the verdict. Report `results` include the started steps, verified saves, and failure stage when applicable. Exit 0 requires every scheduled route, 1 means unsupported or failed, 2 indicates an infrastructure error. A refusal, timeout, crash, invalid reply or incomplete route cannot pass. The runner probes both pinned peers before scoring an eligible candidate. A missing or incompatible reference at preflight is an infrastructure error. A failure is a route failure, not automatic blame on the candidate. No exceptions from other suites apply.

## Wire profile

A candidate must advertise `exchange-root-bool@1` or all three of `core@1`, `binary@1` and `changes@1`. The narrower capability reuses [v2 wire shapes](protocol.md) without opting into ordinary scenarios. It covers the scheduled inputs only, inside the [bounded reader profile](read-checkpoint.md), not every possible file below its resource ceilings. The reader capabilities are separate. Every fresh process must identify itself and retain its selected profile. One handle `a` per process. After `reset`, use either `load` with an actor and one document, or `create` with an actor followed by `apply` of the full ordered array. `edit` commits one ordered array of fresh root puts, time zero by omission, absent message. No overwrites or concurrent keys. Example after importing H with actor `bb`:

```jsonl
{"op":"edit","doc":"a","do":[["put",["b"],{"bool":true}]]}
{"op":"inspect","doc":"a"}
{"op":"changes","doc":"a","since":[]}
{"op":"changes","doc":"a","since":["3862fdf3ba3ad0e746308fa3e5ad2d91ce458c47a229d1478cb6cbb00925585f"]}
{"op":"save","doc":"a"}
```

`inspect` returns the current observation. Require exact state, empty objects and conflicts, heads, graph and actor map. Optional marks, spans and conflict values must be empty if present. Optional metadata must report exactly zero time and no message or author for each change. `changes` returns canonical individual uncompressed chunks in dependency order, excluding `since` and its ancestors. `save` returns one uncompressed document (checkpoint evidence budget: 4096 bytes per save). `apply` delivers new dependency-ordered chunks, not duplicates or pending changes. Successful mutations return null. No new request or response shapes.

## Schedule and basis

| Prefix | Writer | Actor / sequence | Assignments in order |
| --- | --- | --- | --- |
| H | Stored Rust fixture | aa / 1 | 1 n:null, 2 f:false, 3 t:true |
| S | Candidate | bb / 1 | 4 b:true |
| J | JavaScript | cc / 1 | 5 c:false |
| R | Rust | dd / 1 | 6 r:true |

Every change depends only on the previous tip except H, which has no parents. Distinct keys mean no operation predecessors. Start at one plus the prior maximum. These exact writer conventions are checkpoint policy, not the only valid Automerge history. [Vectors](../runner/exchange-vectors.js) pin the [original fixture](../fixtures/atomic-02-null-bool.json) and four full hashes, then separately change `bb` to `00` to reorder the actor table, resume `aa` at sequence 2 instead of `dd` in a fresh Rust continuation, and generate a fourth schedule with seeded actor IDs, keys and two ordered puts at S (the first key starts with U+FEFF, which must survive as key data). Expected observations, change bytes, assignments and traces are derived before scheduling and checked via reconstruction on both carriers. Generator and decoder share encoding helpers. The two pinned peers share a Rust core lineage; agreement is not proof.

Each schedule runs eight isolated combinations, choosing only a document or only a full batch at each of three boundaries: H to candidate, S to JavaScript, candidate's J to Rust. JavaScript sends only J back to the still-open candidate at S. Rust sends only R back to both handles at J. Check the absolute prefix and full exported batch at import and after every edit or delta, plus exact one-change exports from the prior tip and independently reconstructed saves after each extension. Transfer the actual bytes returned by each peer; never substitute generated witnesses. Different document encodings may pass.

In each route four fresh candidate processes reopen its S and J saves, JavaScript's J and Rust's R. Three fresh Rust processes also reopen the candidate's S, J and R saves. A self-reader and a semantic column decoder can both miss run encodings rejected by released peers. These seven checks are additional requirements, not replacement routes. The [scheduler tests](../tests/exchange.test.js) inject checked prefixes to isolate delivery faults; they are not interoperability results.
