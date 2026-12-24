# Architecture and comparison rules

## The boundary

The CLI reads JSON and validates shapes with Ajv, then checks names, ranges and required capabilities. It keeps a subprocess per selected adapter and routes named documents to their owners. Each scenario begins with reset. The runner owns checkpoints and byte batches. Adapters only see concrete requests. A self-pair uses distinct document handles in the same process, still exchanging serialized data. The runner never imports Automerge.

We considered TypeScript for static checks, Python for standard-library subprocess support and Rust for a standalone executable. Plain modern JavaScript keeps the JS reference runtime, skips a compilation step and lets contributors install only Ajv for the runner. Schema validation guards the language boundary. The tradeoffs are runtime type errors, memory used for JSON reports and a Node requirement for the CLI. Decimal strings avoid precision loss. Rust and JS dependencies live in separate locked packages. The [Swift adapter](../adapters/swift/README.md) uses the official SwiftPM release and its published XCFramework. The adapter converts visible object IDs using the version-specific Swift debug representation. Scalar conflict IDs are unavailable.

An in-process binding would tie new implementations to Node. One process per operation would need state serialization and lose pending changes. HTTP introduces ports, server lifetimes and request routing. Persistent JSON Lines leaves state local, is easy to trace, and permits an adapter written with ordinary standard I/O. Sequential calls avoid request IDs. Hex costs two characters per byte. Repeated full inspections and process I/O make this unsuitable for microbenchmarks. Manifests execute trusted local programs directly without a shell. Adapters are not sandboxed by the runner.

## What counts as evidence

| Basis | Use | Example |
| --- | --- | --- |
| specified | Published specification or explicit API/portable contract | Scalar splice deletes exactly the requested span |
| invariant | Relation independent of a particular writer | Two merge orders over identical changes converge |
| reference | Observation from a named version or source revision | Which equal-clock concurrent assignment is visible |
| proposed | What we think is right, though no version does it yet | Recovering a damaged file into an empty document keeps every change before the damage |

A scenario sets a default basis and source. Checks may override them. The generic history consistency checks and preservation of imported identity are invariants. A committed fixture is a reference observation. In particular a regression port can preserve a valuable observation without turning it into a universal requirement. The binary draft does not settle which concurrent value wins, the order of items inserted at the same place at the same time, or what an increment does to several counters. Expectations that depend on these are references. Another implementation can differ from them and still converge.

Every failed expectation reports its basis and source. A check's own basis replaces the scenario's. Three cases do not follow the scenario. An inconsistent history is always an invariant failure. A difference from an oracle is a reference failure that names the oracle. Importing a fixture must match a reference observation, while editing and reloading it afterwards tests invariants. Crashes and timeouts have no basis.

## Comparing observations

1. Compare typed leaves exactly. No text normalization, locale collation, scalar coercion or float tolerance. Maps compare by key, lists by position. Compare visible objects by path and creation ID. Compare each conflict by path and candidate operation ID including its typed value. Hidden descendants are materialized as values. IDs and further conflicts under losing subtrees are not compared.
2. The complete graph must be closed, acyclic, and have the reported tips. Check sorted dependency and head sets. A checkpoint at previous heads is evaluated on the target's own stored history. It can be compared with the earlier reading, including its graph.
3. `expect` selects entire observation fields. `same` compares all fields, including hashes and parent sets. Use it for replicas that received the same changes, reloads, replayed batches or historical views. Two independent authors can produce semantically equal documents with different operation sequences. Use explicit state assertions in that case. No cross-writer hash equality is assumed.
4. A save/load or change transfer succeeds through observation equality. Never compare two freshly compressed document files for equality. The digest on a committed payload checks accidental edits to that artifact. Fixture verification separately recreates a controlled writer history and checks the stored observation, then reads both encodings. It does not require the writer to reproduce the original file bytes.
5. The report comparator indexes by scenario ID and ordered adapter names, ignoring versions and reproduction commands when deciding equality. It returns both records when behavior changes, including observations of freshly created histories. A difference merits review even when both versions pass. See [the measured example](results.md#release-comparison).

## Determinism and limitations

Actors are fixed per handle. Each edit is one transaction at Unix second zero, without a message. Equal assignments may produce no change. Rust uses AutoCommit, JS uses change and Swift uses commitWith. Historical inspection uses fork_at or a clone of a view. No writes occur on temporary historical clones. The generator uses a 32-bit linear congruential generator started from a mixed seed, so nearby seeds give unrelated schedules. It has deterministic actors, a common base, independent per-replica edits, reverse merge order, repeat delivery, persistence, history and a counter total computed outside Automerge. The optional disjoint schedule assigns each actor its own scalar key and keeps the remaining operations and relational checks. Schedules that share scalar keys require conflict IDs. Count N runs consecutive seeds starting at the supplied seed. Retain the JSON as well as the seed across generator revisions.

Protocol failures, timeouts and process exits are infrastructure errors. An adapter rejection on a supported operation is a failure unless the step explicitly tests rejection. After a crash or timeout, the runner starts a new process for the next scenario, so one failure does not hide the results of the others. An adapter that has never answered hello correctly is not restarted. A process could misreport its state or several adapters could share a bug. Neither agreement nor these finite schedules prove general correctness.
