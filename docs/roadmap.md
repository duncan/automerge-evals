# Next milestones

This page sets the direction. Work that is ready to pick up is in the [issues](https://github.com/duncan/automerge-evals/issues).

See the [upstream candidate review](upstream-candidates.md) for prioritized scenarios, prototype results and links to the original tests.

1. **Independent evidence.** Track upstream support for scalar operation IDs, stable object identity and exact millisecond timestamps. Run the upstream interop exemplar including maximum uint64 where the public API permits. Explore a separate native Swift implementation outside this repository. Add model-based sequential list and map assertions to reduce reliance on shared core logic.
2. **Simpler tools.** [Shrink crashes and timeouts](https://github.com/duncan/automerge-evals/issues/12), and [simplify the runner and generators](https://github.com/duncan/automerge-evals/issues/13).
3. **Richer contracts.** [Extend the random cursor schedules](https://github.com/duncan/automerge-evals/issues/10), [settle what a cursor on a deleted character does](https://github.com/duncan/automerge-evals/issues/9) and [remove the generator workarounds](https://github.com/duncan/automerge-evals/issues/11) as upstream fixes land. Cover cursors used in a different object, start cursors and cursor bytes. Extend rich text to replacing blocks. Add patches and Unicode boundary cases. Investigate nested conflicts inside losing objects, NaN payload behavior, and whether list text identity can be recovered portably.
4. **Transport.** Separate streaming incremental save/load from the current change suffix exchange. Add per-peer state machines for sync V1/V2, loss, reordering and quiescence. Add upstream malformed fixture cases and capability-specific rejection tests. Treat fragments, author masking and attestation as distinct experimental profiles.
5. **Scale.** Stream large reports. For performance, reuse licensed edit traces with fixed digests and final-state checks. Measure warm and cold native operations, peak memory and encoded size separately from JSON transport. Record machine, toolchain, build profile, sample distribution and comparison baseline.
