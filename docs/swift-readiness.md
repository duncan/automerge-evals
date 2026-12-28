# Swift readiness report (proposal)

For one upstream Swift → fork comparison, what got worse, what still isn't tested, and what should we reproduce next? Start with a read-only Markdown view of saved JSON. No new test runner, combined pass rate or release gate. The examples below use the [upgrade and release policy](running.md#check-an-upgrade), [failure attribution](../runner/failure-attribution.js) and [three-build migration](running.md#three-build-migration) reports.

The [strict upgrade evidence bundle](swift-evidence.md) is available now. The combined report below remains a proposal.

## What a reviewer would see

Partial example using the [#62 observations](https://github.com/duncan/automerge-evals/pull/62) for one scenario. Short revisions here only. Missing means **not supplied in this example**, not that a test failed or was never run.

```text
Evals 0257ad14 | Swift 0.7.2 aa45d17a → swift-fork 4ec9e56c (locked core 0.13.0)
Scope: list-increment-conflict only | Strict upgrade: BLOCKED (1) | Policy: not supplied

Regression · scenario · list-increment-conflict · invariant · automerge#1847
  passed → expected-failure. After deleting index 2, the wrong item remains.
  Step 12 edited/state/l/list/1/str: expected {"str":"b"}, got {"counter":"1"}
  Rust 0.13.0: signature-match. JS 3.6.0: different-signature (step 15, after reload).
  Possible inherited core failure; cause unresolved. Patched comparison: missing.
  Replay: ./automerge-eval run --id list-increment-conflict --adapter swift-fork --manifest generated/head/automerge-swift/Evals/.build/versions.json
  Next: replay with only the core patch changed; check the edit and reload directly in Swift.

Full coverage: missing | Migration: missing | Native Swift: missing on both builds
```

## Assemble one review

**Inputs still needed:** the [nightly fork job](../.github/workflows/head.yml) saves migration JSON and failing schedules, but its suite summaries are Markdown and it doesn't run `upgrade`. Archive full per-suite JSON and run `upgrade --json` for each candidate first. The [coverage renderer](../runner/coverage.js) uses the pinned manifest; fork coverage needs the fork manifest and its own results.

Keep a small index beside the raw artifacts. Record the evals commit, commands (including filters, profiles, profile versions and seeds), exit codes, platform/toolchain, artifact paths and digests. Archive the manifests and lockfiles. Identify each build by name, version and full revision **plus** adapter revision, core source/version and patch digest if applicable. Distinguish a lockfile pin from verification of the linked binary. Existing JSON alone doesn't establish all of this.

Check the index against the inputs before joining. Keep mismatched builds, evals revisions, duplicate rows and unknown formats out of comparisons and show why. Label partial selections, missing artifacts and infrastructure errors separately. Keep valid reports even on nonzero exit. Link each finding to its original JSON row and reproduction command.

| Section | What to show |
| --- | --- |
| [Adapter coverage](../runner/coverage.js) | Per build and suite: passes, expected and other failures, unsupported and skipped. Separate fixture imports, ordered pairs and generated schedules. Identify missing capabilities on Swift vs its peers. Never substitute pinned coverage for fork coverage or distinct values for operation IDs. |
| [Strict upgrade](running.md#check-an-upgrade) | Use `exitCode`, transition counts and both outcomes. Lead with blockers, then fixes, coverage changes and unchanged failures. Keep unexpected passes visible for xfail review. Coverage gained means executed, not passed. |
| Attribution (#62) | Join by suite, ID and exact fixed peer, preserving writer/reader direction. Show reference outcomes and signature comparisons, including missing evidence. Keep the assertion's basis and source. |
| Migration (#64) | Show `offline-votes` separately: `swift → rust-0.12.0 → swift-fork` and back, using the fork manifest. Include checkpoint or history difference and replay. Unsupported is a non-pass; pair successes cannot fill this row. |
| Release policy (#60) | Only display `upgrade.policy` when supplied: verdict, exit code, accepted/resolved/stale entries, issues, reasons and mismatch causes. Even `allowed` leaves the strict regression visible. A case stops at its first failing assertion, so an accepted signature says nothing about later steps. Policy covers neither migration nor native checks. |

**Inherited or unexplained?** An unchanged baseline failure predates the upgrade. A new Swift regression matching a pinned Rust assertion suggests inheritance from the core, not proof. Otherwise leave it unexplained, not “Swift bug”. A common issue number isn't a signature. For [#1847](../scenarios/regressions/list-increment-conflict.json), compare the locked and patched cores as separate candidates against the same baseline with the same Swift source, adapter, cases and peers. Give the patched build a distinct manifest identity so exceptions cannot carry over.

**Compare the underlying assertions, not just statuses or blocker counts.** A new name loses expected failures keyed specifically to `swift-fork`. In a full upgrade from Swift 0.7.2 to fork `4ec9e56` with no peers, renaming the same fork binary alone raised the blocker count from two to seven: two cursor and three mark failures were no longer classified as expected. Run that control before changing the core. Compare the step, path, expected and actual values (or rejection details) for each matched case and peer. Show classification changes separately; don't silently copy exceptions. A pass with the patch supports a patch effect only for that build; never replace the pinned result.

## Native Swift evidence

[Native capture](swift-native.md) writes a separate `swift-native/v1` report per build, independent of wire and upgrade formats. The released Swift report uses [direct probes](../adapters/swift/Sources/Probes.swift) (`swift-api.json`), not adapter replies. It records build identity, probe source revision, command, stable check ID and revision, inputs, raw observation or error, and expectation with basis/source if asserted. Compare only matching check revisions and inputs. Show observation-only, unavailable API, not run and error distinctly. The fork report currently says `unavailable` because it has no matching probe. Do not infer a regression from the known run-to-run variation in `unicodeMarkNames.textPatches`.

For example, show raw `Date` milliseconds in/out beside, not inside, adapter results: the [adapter adjusts writes](../adapters/swift/README.md#what-the-public-api-permits). A portable round trip can pass while a direct write loses a millisecond. Neither result cancels the other.
