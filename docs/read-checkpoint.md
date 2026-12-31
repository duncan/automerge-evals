# Proposal: a read-only checkpoint

**Design only.** The proposed checkpoint has no command, schema or results today. The question is whether a reader can recover the same typed assignments and history from either encoding, before it can author a change.

[Protocol v2](protocol.md) allows a partial `hello`, but [scenario eligibility](../runner/schema.js) always starts with `core@1`, including edits. Fixtures add `binary@1` (save/load) and `changes@1` (export/apply). The [fixture runner](../runner/fixtures.js) checks both imports, **each followed by** a write, save/reload and export/reapply. Even the [empty rung](binary-ladder.md) needs a writer. Neither `inspect` nor the stored observations give a full assignment trace.

## First profile: distinct root keys

Admit the empty history or nonempty changes consisting solely of root-map sets of null, false or true. Each key occurs once across the **entire** history. No predecessors, overwrites, same-key races, other scalars or hidden writes. Use uncompressed columns and chunks only. Start with [empty](../fixtures/atomic-01-empty.json) and [null/bool](../fixtures/atomic-02-null-bool.json); verify [writer provenance](../fixtures/reference.json), scenario and payload digests before reuse.

Propose `read-root-bool@1` for ordinary reads and `trace-root-bool@1` as an optional addition requiring the first. Neither requires nor grants core, save, export or writable handles. A separate runner schedule would reuse v2 JSON Lines, `hello`, version checks and `reset`, with two stateless requests:

* Read one saved document chunk as lowercase hex.
* Read an ordered array of individual hex change chunks into empty state, including `[]`. Preserve boundaries; require dependencies first, without sorting or buffering. Test every prefix as a fresh input.

Send one representation per fresh run, never case names, companion bytes or answers. Repeat with a trace flag only for the second capability. Require the same observation plus trace. Score the levels separately: each needs both routes and its controls. Show per-route results outside scenario and post-import fixture totals. Never relabel previous passes.

A missing capability is **unsupported**. A wrong answer, malformed reply, crash or timeout on a claimed route **fails**. Missing tools, broken pins or inconsistent reference evidence are **infrastructure errors** blocking a verdict. Neither unsupported nor blocked counts as passing.

## Evidence and judge controls

**Ordinary read, trace off.** Compare the pinned [observation](protocol.md#observation) exactly: tagged `state` (null differs from absence), empty `objects` and `conflicts`, sorted `heads`, full hash → sorted immediate dependencies (`graph`) and hash → actor (`actors`). No actor-relative renaming or transitive reduction. Require a closed DAG, identical graph and actor domains, each actor's changes causally ordered and heads exactly all tips. Test wrong tags, substituted actors or hashes, duplicate or missing edges, cycles and a dropped second tip. Each batch prefix adds exactly the independently expected change to the previous graph.

**Assignment trace.** For each full hash require actor bytes, sequence, direct dependencies, start and maximum counters, raw signed time, message bytes and trailing suffix bytes, and ordered assignments (operation ID, root, exact key, tagged value, empty predecessors). Require reproduced complete uncompressed change bytes, not just parsed fields. Reconstruct them from document rows on the document route and re-encode decoded changes on the batch route. This is not a fresh document byte comparison.

A separately pinned decoder independent of the reader must reconstruct each route from its bytes alone. Check reproduced bytes against the canonical individual chunks, recompute full hashes from the change encodings and replay assignments to corroborate the observation. Match by hash, not row order. For this profile require shortest integers and canonical column runs: maximal repeats of two or more, maximal literal stretches between repeats or nulls, coalesced null runs and alternating boolean runs starting with false (only that initial run may have length zero). Reject alternative run splits rather than silently normalizing before hashing. This strict policy is a checkpoint choice, not a claim about all [format readers](binary-format.md).

Mutate traces while keeping ordinary observations correct. Reject altered bytes or metadata and enforce:

* Unique actor sequences from one. Each actor's previous change must be in its transitive dependency closure. Accept A1 → B1 → A2 without a direct A1 edge; reject A2 depending only on an unrelated branch.
* Start strictly above the largest operation counter anywhere in that closure (zero if empty). Allow gaps; do not use a global clock. Within a change require consecutive counters from start through maximum. Every row must belong exactly once to its owning actor and change interval. Reject missing, duplicate, unowned or reassigned rows; equal counters on different actors are valid.

## Input controls and held-out cases

Run negative inputs on ordinary reads and again with tracing. Require an explicit error, not partial state, for a wrong checksum on either route, an unowned document row, a batch with a missing dependency, or a history violating actor closure or the start bound. Include a valid counter gap as a positive control. Repair outer checksums when testing deeper faults. Retag a standalone boolean change and recompute its checksum: accept the new value **and new identity**. Retag the corresponding document and repair its checksum but retain its stale head: reject. These are separately labelled inputs, not a pair expected to agree. Conflicting evidence inside a malformed input calls for the specified rejection even if peer implementations accept it; peer votes never set expectations.

After freezing the reader, generate held-out cases with multiple sets per change, independent siblings in both legal orders, multiple tips, joins and indirect actor resumption. Vary actor bytes so document table indices remap relative to change-local actors. Pair each prefix with its own saved document. Fix transaction boundaries, actors and times per replay; retain seed, recipe, revisions, bytes and expectations.

**Later extension only.** Add signed integers, strings, bytes and timestamps, then overwrites and concurrent same-key assignments. [Multi-actor](../fixtures/atomic-11-multi-actor.json) and [conflict reload](../fixtures/conflict-reload.json) belong here. Require hidden writes, predecessor links and all conflict candidates by operation ID, even for equal values. Check winner identity separately as pinned behavior.
