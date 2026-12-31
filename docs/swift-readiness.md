# Swift upgrade review

Render a Markdown report from one strict upgrade and its companion evidence. It answers what regressed, which comparisons became possible, what still isn't tested and where to reproduce a difference. It does not run adapters, modify evidence, calculate a combined pass rate or decide whether to release.

## Read an archive

Use a trusted checkout with the root Node dependencies installed. No Swift, Cargo, Git, adapter builds or network are needed to render. Use the same verifier revision to reproduce a report exactly.

```sh
node runner/swift-readiness.js generated/review > generated/review/README.md
```

The command writes Markdown to stdout. Keep the report beside these **directories**, not inside any of them, so its relative links work:

| Directory | Evidence |
| --- | --- |
| `upgrade/` (required) | [Strict Swift upgrade](swift-evidence.md), selected catalog, versions, manifest, locks, commands and digests |
| `attribution/` | [Pinned Rust and JavaScript upgrades](swift-attribution.md) with the same selection and fixed peers |
| `coverage/` | [Full catalog and bounded generated sample](swift-coverage.md), even for a filtered upgrade |
| `checkpoints/` | [Swift and Rust checkpoint gate](swift-checkpoints.md), fixed seed, independent of catalog selection |
| `migration/` | [Offline ballot](swift-migration.md) through Rust 0.12.0, including the return journey |
| `native/` | [Direct public API evidence](swift-native.md), independent of adapter behavior |

Use `--evals-revision SHA` to require an exact capture commit. Missing companions are labeled, not counted as passes. Each supplied companion must verify against this exact upgrade index. Invalid companions are excluded with a diagnostic in the report and exit **2**. An invalid upgrade, wrong requested revision or invalid policy stops rendering with exit **2**. Exit **0** means the supplied evidence verified and rendered, **even when the strict upgrade is blocked, nothing ran or a probe failed**. Read the separate verdicts. Treat displayed commands as archived data, not trusted shell input.

For an optional policy comparison, append `--accepted-regressions FILE` using the [existing format](running.md#check-an-upgrade). This evaluates the explicit external file against the verified strict rows, not a second run. Keep that file for reproduction. Its digest, scope and accepted, resolved and stale entries are separate from the strict verdict. A case stops at its first failing assertion. No policy covers checkpoints, migration or native checks.

## Capture a new review on macOS

Follow the [upgrade setup](swift-evidence.md#capture-on-macos) first. Use a new directory and leave the checkout, binaries and inputs unchanged throughout. A valid blocked upgrade is still useful evidence. If capture exits 2, only continue when the bundle itself verifies; keep the individual capture statuses for automation.

```sh
set -e
review=generated/review
mkdir "$review"
node runner/evidence.js capture "$review/upgrade" || node runner/evidence.js verify "$review/upgrade"
for section in attribution coverage migration native checkpoints; do
  node "runner/swift-$section.js" capture "$review/upgrade" "$review/$section" ||
    node "runner/swift-$section.js" verify "$review/upgrade" "$review/$section"
done
node runner/swift-readiness.js "$review" --evals-revision "$(git rev-parse HEAD)" > "$review/README.md"
```

## Interpret the results

The strict exit applies to the upgrade selection only. Read **candidate outcomes** alongside **transitions**. For example, on evals `fe55e632fe0a2999b570bd167d1f6b0d231138af` with [fork 0118947](https://github.com/duncan/automerge-swift/tree/0118947401ea1b7bb48a4389e3d988c9ef7d6c11), 77 of 82 newly exercised comparisons passed; five exposed expected failures. A sixth expected failure was already present on both sides. A full upgrade is not the same selection as the coverage matrix. Ordered pairs appear under both participants; don't sum adapter totals.

As a control, changing only the manifest build name from `swift-fork` to `swift-control` on that same executable, with both fixed peers, kept all 304 transition labels unchanged but moved the strict exit from 0 to 1. Five expected failures became failures and 16 passes became unexpected passes because build-specific `xfail` entries no longer applied. Those are classification changes, not new behavior. The report shows the outcomes from one verified upgrade; it does not run a rename control or combine different candidates.

### Historical blocked example

Illustration, not current output. Partial example using the [#62 observations](https://github.com/duncan/automerge-evals/pull/62) for one scenario. Short revisions here only. Missing means **not supplied in this example**, not that a test failed or was never run.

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

**Inherited or unexplained?** An unchanged baseline failure predates the upgrade. A new Swift regression matching a pinned Rust assertion suggests inheritance from the core, not proof. Otherwise leave it unexplained, not “Swift bug”. A common issue number isn't a signature. For [#1847](../scenarios/regressions/list-increment-conflict.json), compare the locked and patched cores as separate candidates against the same baseline with the same Swift source, adapter, cases and peers. Give the patched build a distinct manifest identity so exceptions cannot carry over.

**Compare the underlying assertions, not just statuses or blocker counts.** A new name loses expected failures keyed specifically to `swift-fork`. In a full upgrade from Swift 0.7.2 to fork `4ec9e56` with no peers, renaming the same fork binary alone raised the blocker count from two to seven: two cursor and three mark failures were no longer classified as expected. Run that control before changing the core. Compare the step, path, expected and actual values (or rejection details) for each matched case and peer. Show classification changes separately; don't silently copy exceptions. A pass with the patch supports a patch effect only for that build; never replace the pinned result.

## Native Swift evidence

[Native capture](swift-native.md) writes a separate `swift-native/v1` report per build, independent of wire and upgrade formats. The released Swift report uses [direct probes](../adapters/swift/Sources/Probes.swift) (`swift-api.json`), not adapter replies. It records build identity, probe source revision, command, stable check ID and revision, inputs, raw observation or error, and expectation with basis/source if asserted. Compare only matching check revisions and inputs. Show observation-only, unavailable API, not run and error distinctly. The fork report currently says `unavailable` because it has no matching probe. Do not infer a regression from the known run-to-run variation in `unicodeMarkNames.textPatches`.

For example, show raw `Date` milliseconds in/out beside, not inside, adapter results: the [adapter adjusts writes](../adapters/swift/README.md#what-the-public-api-permits). A portable round trip can pass while a direct write loses a millisecond. Neither result cancels the other.

## Nightly publication

The macOS job of [Automerge head](../.github/workflows/head.yml) publishes a short summary and a separate **swift-readiness** artifact. Download that artifact into a new directory. Its root contains `README.md`, `exits.txt` and the evidence directories above. To reproduce a complete review from the workflow run's evals commit, with root dependencies installed:

```sh
gh run download RUN_ID -n swift-readiness -D generated/download
node runner/swift-readiness.js generated/download --evals-revision "$(git rev-parse HEAD)" > generated/review.md
cmp generated/download/README.md generated/review.md
```

A failed job can still have useful evidence. The job preserves a nonzero strict upgrade exit, attempts all companions when the parent verifies, and uploads partial output even on failure. `exits.txt` records command exits, not assertion counts. A capture or render error fails the step. The ballot and [checkpoint regression gate](swift-checkpoints.md) must both hold, independently of the strict verdict. Reference upgrade exits, coverage rows and native assertions are evidence, not additional release gates. Read the report even on a green run.

The original **swift-fork** artifact retains the comparison, ballot JSON and rotating random schedules. If the companion cannot be produced, the standalone ballot runs separately; it does not fill a gap in the verified report. The **head** artifact covers upstream Rust and JavaScript, including the direct PatchLog test, not the Swift fork.
