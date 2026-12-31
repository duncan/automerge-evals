# Proposal: a read-only checkpoint

**Design only.** No command, capability or result below is available today. The question is whether a reader can recover the same typed assignments and history from either encoding, before it can author a change.

[Protocol v2](protocol.md) allows a partial `hello`, but [scenario eligibility](../runner/schema.js) always starts with `core@1`, including edits. Fixtures add `binary@1` (save/load) and `changes@1` (export/apply). The [fixture runner](../runner/fixtures.js) checks both imports, **each followed by** a write, save/reload and export/reapply. Even the [empty rung](binary-ladder.md) needs a writer. Neither `inspect` nor the stored observations give a full assignment trace.

## Proposed eligibility and scoring

Start with root-map scalar puts (null, bool, safe signed integer, string, bytes and timestamp), including overwrites and concurrent assignments. Select cases by **all** operations, not just visible values. Exclude deletes, counters, nested objects and sequences from this first profile.

Use a separate runner schedule and two explicit, versioned read capabilities: ordinary read of this profile, then optional assignment trace requiring ordinary read. Neither implies or requires core, save, export or writable handles. Reuse v2 JSON Lines, `hello`, version checks and `reset`. Propose two stateless requests:

* Read one saved document as lowercase hex.
* Read one array of individual hex changes, dependencies first, into empty state. Preserve order and boundaries; include the empty batch. No buffering or sorting to repair bad order.

Send only one representation per fresh run, never the case name, companion bytes or answers. Each request returns the current observation; repeat with a trace flag for the second capability, requiring the same observation plus trace. The runner owns assertions. A case passes a level only on **both** inputs; show each path separately. Missing capability is unsupported; a claimed read that errors, times out, crashes or returns incomplete or wrong data fails. Report read and trace separately from scenario and post-import fixture totals. Never infer either result from old passes or promote read success to write coverage.

## Evidence required

**Ordinary read.** Compare each result directly to the pinned [observation](protocol.md#observation): exact tagged `state`, `objects` (empty here), `conflicts` including winner and losers by operation ID even for equal values, sorted `heads`, full hash → immediate dependency sets (`graph`) and hash → actor (`actors`). Preserve scalar spelling, pointer escaping and type distinctions. No actor-relative renaming, transitive reduction or value-only conflict comparison. A winning value alone does not identify its operation.

**Trace.** Key changes by full hash, with actor, sequence number, direct dependencies, starting operation counter and ordered assignments. Record each assignment's `counter@actor`, target object and exact key, tagged value and predecessor IDs. Include superseded writes. Identify live candidates and winner by ID per key. Compare by identity, not document row order or an arbitrary ordering of concurrent changes.

Require a separately pinned decoder independent of the reader to reconstruct changes from the document and decode individual chunks independently. Recompute full change hashes from canonical change encodings, not checksum prefixes or supplied heads. Match both inventories, including assignment ownership and predecessors, and verify each batch entry adds exactly its expected hash after its dependencies. Replay assignments to check live sets and typed observations; label winner choices as pinned behavior, not format invariants. Disagreement in reference evidence blocks scoring. Agreement between two reader outputs alone proves neither correct.

## Cases and controls

Verify [writer provenance](../fixtures/reference.json), scenario and payload digests before reuse. [Multi-actor](../fixtures/atomic-11-multi-actor.json) joins its branches; [conflict reload](../fixtures/conflict-reload.json) retains two tips. Add held-out histories generated after freezing the reader, varying actors, keys, types, transaction boundaries and legal sibling order. Include equal concurrent values, multiple puts in one change and different histories with identical visible state. Fix actors and times per replay; retain seed, recipe, both byte inputs, revisions and expected results separately from public examples.

Test the judge with deliberately wrong replies at each level:

* **Ordinary, no trace:** reject a changed tag, dropped candidate, substituted hash or actor, missing or duplicate edge, cycle or lost tip. Require a closed DAG, identical graph and actor domains, and exactly all nodes unused as dependencies as heads. Accept multiple tips. Each actor's changes must form one causal chain, not merely appear in order in the array.
* **Trace, observation unchanged:** require unique consecutive sequences starting at one. Each actor's previous change must be in the new change's transitive dependency closure. Accept A1 → B1 → A2 without a direct A1 edge; reject A2 on a branch unrelated to A1. Require every decoded operation exactly once in its owning change's actor and counter range. Reject orphans, duplicates, reassignment across same-actor changes, missing hidden writes, false predecessors and swapped equal-value winner IDs. Equal counters on different actors are valid.
