# Next milestones

This page sets the direction. Work that is ready to pick up is in the [issues](https://github.com/duncan/automerge-evals/issues).

See the [upstream candidate review](upstream-candidates.md) for prioritized scenarios, prototype results and links to the original tests.

1. **Independent evidence.** Track upstream support for scalar operation IDs, stable object identity and exact millisecond timestamps. Run the upstream interop exemplar including maximum uint64 where the public API permits. Explore a separate native Swift implementation outside this repository. Add model-based sequential list and map assertions to reduce reliance on shared core logic.
2. **Richer contracts.** [Settle what a cursor on a deleted character does](https://github.com/duncan/automerge-evals/issues/9) and [remove the generator workarounds](https://github.com/duncan/automerge-evals/issues/11) as upstream fixes land. Let scenarios expect a refused lookup, then cover malformed cursor text and cursors used in a different object or before their element existed. Cover start cursors and cursor bytes. Extend rich text to replacing blocks. Add patches and Unicode boundary cases. Investigate nested conflicts inside losing objects, NaN payload behavior, and whether list text identity can be recovered portably.
3. **Transport.** The [reserved capabilities](protocol.md#reserved-capabilities) mark where patches and incremental saves belong. Separate streaming incremental save/load from the current change suffix exchange. Extend sync to read-only peers, reading another implementation's saved state, and damaged messages. Add upstream malformed fixture cases and capability-specific rejection tests. Treat fragments, author masking and attestation as distinct experimental profiles.
4. **Scale.** Stream large reports. Speed is out of scope: these evals compare behavior, not performance.
