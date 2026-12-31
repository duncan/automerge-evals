# Concurrent root registers through documents

Can a reader recover the identities of two competing assignments from a document, delete both, and send back a document from which another process can write again? This optional checkpoint extends the [change-only schedule](registers.md). It is not a fixture result, a general file validator or a sync test.

```sh
./automerge-eval register-documents --adapter rust --seed 42
./automerge-eval register-documents --adapter NAME --manifest adapters.local.json --seed 42 --json
```

Run with the same installation, [protocol](protocol.md), transport, seed and exit conventions as `registers`. Require `register-root-bool@1` **and** `register-document-root-bool@1`, or all of `core@1`, `binary@1`, `changes@1`, `conflicts@1`. The new capability adds `load` with an explicit actor and `save` of a single uncompressed type-0 document in this schedule. The change-only capability alone is unsupported, not a pass. No new wire shapes.

## Schedule

Use the nine [register histories](registers.md) including the equal-valued conflict, concurrent deletes and resuming actor. For each, vary sibling arrival order, reference (Rust or JavaScript) and whether the candidate plays A or B. These are **72 routes**, not 72 independent histories. One route uses seven fresh processes:

1. A applies generated base and sibling changes, one at a time, and saves the joined document.
2. B loads that save as the scheduled resolver, performs the resolution and saves the resolved document.
3. A loads the resolution as actor `ee`, writes a Boolean at the resolved key (false after true, true otherwise) and saves the continued document. Its sole dependency is the resolution. A deleted assignment is not a predecessor.
4. B loads the continued document. In this and the following readbacks use idle actor `ffff`, as at creation.
5. Each product independently reopens each of its own saves (three more processes).

No receiver gets a companion batch. Check all six observation fields and canonical change exports at every prefix, load and edit. Allow only the two independent siblings to swap order. Check each edit's delta against the scheduled bytes relative to the loaded heads. Time defaults to zero; one operation per change. The two peers share implementation lineage; their agreement is not the oracle.

## Save checks

[Check each actual file](../runner/register-document-witness.js) against the scheduled transactions before sending it on. Require bounded framing, exact actor table, dependency-first history with actor sequences, maxima, time, metadata and immediate parents, expected full heads and matching optional physical indices. Compare all physical puts in UTF-8 key then operation order, including overwritten puts. Compare each successor group as a multiset with no extra IDs. Deletes have no physical row; a delete of both contenders must appear as the same ID on both source rows. See the [binary notes](binary-format.md) and the [binary draft](https://github.com/automerge/automerge-binary-format-spec/tree/e24b3077eaeabf6c7eef0111d0175be0885a898f). These admission rules are for this checkpoint, not universal validity claims.

The witness uses the expected hashes of known one-operation transactions after checking their fields; it does not reconstruct arbitrary documents. Do not compare saved bytes between products. The JSON report retains scheduled inputs and returned files (up to 4096 bytes per save for these small histories); its evidence digest covers expected inputs, not actual outputs. Replay with the recorded seed and builds. A rejected save or invalid witness fails the route. See [scheduler controls](../tests/register-documents.test.js) and [witness controls](../tests/register-document-witness.test.js).
