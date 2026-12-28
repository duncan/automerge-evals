# Running the evals

The [README](../README.md#try-it) shows the quickest start, with JavaScript only. This page covers everything else.

## All implementations

For the full local suite, install Rust with Cargo (native adapter tested with 1.91.1). On macOS, also install Xcode with Swift 6. SwiftPM fetches the [official Swift package](../adapters/swift/README.md) and its checksummed XCFramework.

```sh
npm run build
npm run build:versions
# On macOS only
if [ "$(uname)" = Darwin ]; then
  npm run build:swift
fi
npm test
./automerge-eval validate
./automerge-eval run --all
./automerge-eval interop --all
./automerge-eval fixtures verify
./automerge-eval fixtures run --all
./automerge-eval generate --seed 42 --count 10
./automerge-eval generate --disjoint --seed 42 --count 10
tests/random.sh 42 10
```

The executable is also available as `node automerge-eval`. No global installation is needed. The runner never builds an adapter or refreshes an expectation on your behalf.

To test the pinned Rust core’s `Automerge::load_incremental_log_patches` directly, run:

```sh
cargo test --locked --manifest-path adapters/rust/Cargo.toml --test incremental_patch_log
```

This [test](../adapters/rust/tests/incremental_patch_log.rs) replays the logged patches after loading into an empty document and again after loading more changes. The adapter’s `AutoCommit` diff can reconstruct the view even when the log misses events.

## Three-build migration

After the installs and builds above, replay [offline-votes](../migrations/offline-votes.json) with three distinct names from [versions.json](../versions.json):

```sh
npm run migration  # rust-0.12.0 → javascript → rust
# On macOS, with Swift built:
npm run migration -- swift rust-0.12.0 rust
```

The default crosses the JavaScript binding (3.6.0) between two Rust versions. Those are three builds, not three different Rust core releases. The macOS route uses three cores: Swift's 0.7.2, Rust 0.12.0 and Rust 0.13.0.

Use `--manifest FILE` to look up all three names in another manifest instead of `versions.json`. Without names, the same default route applies. For example, after the [head workflow](../.github/workflows/head.yml) builds the Swift fork and generates its manifest, it sends a ballot from upstream Swift through Rust to the fork and back:

```sh
npm run migration -- --manifest generated/head/automerge-swift/Evals/.build/versions.json swift rust-0.12.0 swift-fork
```

The first build saves a ballot and keeps an offline fork. The second opens the file, edits the title and adds votes. The third applies the exported changes, writes again and sends a file home. The first merges with the offline vote, closes the ballot and sends the missing changes back to the third. The JSON scenario checks exact state, including seven votes, and full observations across each transfer. The [history checks](../runner/migration.js) use the hashes first observed for each commit to require the exact graph and authors after edits, both tips at merge and both dependencies on close. Fresh file bytes need not match.

This is separate from the pair matrix and `replay`. Use `npm run --silent migration` for a JSON result with the build names, versions, checkpoints and reproduction command. Any non-pass, including a missing capability, exits nonzero.

## Coverage reports

The [Evaluate workflow](../.github/workflows/evaluate.yml) publishes Rust and JavaScript reports on Ubuntu and macOS, plus Swift on macOS. The reports are not committed, because they would go stale. Each job shows them in its summary and saves the Markdown alongside the raw JSON in its `observations-*` artifact.

Each report counts runs involving that adapter. A Rust → JavaScript run appears in both reports, so their totals overlap. The reports separate missing capabilities from cases blocked only when paired with another adapter. The Swift report also includes direct public API observations.

To render a downloaded artifact at the matching revision, pass its extracted directory to the corresponding command.

```sh
npm run --silent report:rust -- PATH_TO_ARTIFACT
npm run --silent report:javascript -- PATH_TO_ARTIFACT
npm run --silent report:swift -- PATH_TO_MACOS_ARTIFACT
```

Omit the directory to run the full matrix for your platform after building the adapters. Each local report runs 100 seeds per schedule. The Evaluate workflow uses 100 seeds each for `values` and `pastvalues` and ten each for shared and disjoint `rich`. It reuses the same results for every report.

## Investigate a difference

```sh
./automerge-eval run --adapter rust --id queued-tail
./automerge-eval run --all --oracle rust
./automerge-eval interop --pair javascript,rust --id offline-markdown
./automerge-eval generate --seed 42 --out generated
./automerge-eval generate --profile seq --seed 42 --count 10 --oracle rust
./automerge-eval replay generated/rich-42.json --pair rust,javascript
./automerge-eval shrink failures/rich-42.json --adapter javascript --oracle rust
./automerge-eval run --all --json > before.json
# After changing the pins and rebuilding, retain the same adapter names.
./automerge-eval run --all --json > after.json
./automerge-eval compare before.json after.json
```

* **What runs:** `run` selects single-adapter cases. `interop` and `generate` exercise ordered pairs, including self-pairs. The default is every current adapter for this OS: Rust and JavaScript, plus Swift on macOS. Add `--versions` to include the older [pinned builds](../versions.json), or name one, as in `--adapter javascript-3.5.0`.
* **Failures:** each failed expectation states its [basis](architecture.md#what-counts-as-evidence) and source, so you can tell a broken invariant from a changed observation. Unsupported, skipped and expected failures have distinct counts and never contribute to passes. CI checks the known unsupported set separately.
* **Shrinking:** generated failures go to `failures/`. Prefer `shrink ... --oracle rust` whenever an oracle is available, so that reductions keep the oracle passing. Without one, shrinking preserves the exact failure but cannot guarantee that the reduced scenario still makes sense. A crash counts as the same one if it has the same message, ignoring numbers, at the same place in the source. To reduce a timeout, set a lower limit with `--timeout SECONDS`, because every attempt waits for it. The default is 15.
* **Output:** use `--json` for full observations and reproduction commands. Exit 1 indicates a failure, infrastructure error or report difference. Usage and input errors exit 2.

## Check an upgrade

To archive and verify a strict Swift upgrade with its build identities and lockfiles, see [Swift upgrade evidence](swift-evidence.md). [Render a Swift upgrade review](swift-readiness.md) to read it alongside coverage, attribution, migration and native results offline.

`upgrade` runs two named builds from **one manifest** against the same cases. Unlike `compare` (a raw diff of saved reports), it pairs different build names, distinguishes improvements from regressions and can gate a release. After the JavaScript installs in the README, try the [pinned builds](../versions.json):

```sh
./automerge-eval upgrade --baseline javascript-3.5.0 --candidate javascript
# Reverse the direction to see a regression (exit 1), even though it's a known failure in 3.5.0:
./automerge-eval upgrade --baseline javascript --candidate javascript-3.5.0 --id mark-history
# After npm run build and npm run build:versions:
./automerge-eval upgrade --baseline rust-0.12.0 --candidate rust --peer javascript --json > upgrade.json
```

For **automerge-swift** on macOS, `npm run build:swift` builds the baseline `swift` (0.7.2). Build the candidate separately. In a copy of `versions.json`, add a `builds` entry with `family: "swift"`, its command vector (run from this repository's root), exact `version` as returned by `hello`, and source `revision`. Keep the old binary and entry intact. Family xfails apply unless overridden for that exact build. For example, after the fork's build and evaluation step in the [head workflow](../.github/workflows/head.yml), use its generated manifest:

```sh
./automerge-eval upgrade --baseline swift --candidate swift-fork \
  --manifest generated/head/automerge-swift/Evals/.build/versions.json \
  --peer rust --peer javascript
```

Each build runs the single-adapter scenarios, pinned fixture imports (including edits after import) and self-interop. Each `--peer` adds two interop comparisons per case, varying only the writer, then only the reader. A fix can therefore appear in several rows. `--id` restricts all suites to one ID. This compares assertion outcomes, **not** raw observations, generated schedules or binary format rules.

For CI, save `--json` stdout even on nonzero exit. `results` includes every row, identified by `suite`, `id` and optional `peer`. `before` and `after` include runner statuses, diagnostics and reproduction commands, without the observation logs. `from` and `to` distinguish an `unexpected-pass`: the contract held but the xfail is stale. That's a fix if the baseline failed. Ordinary `run` still fails until you review the xfail. `summary` counts transitions, not passes; coverage gained means a case now **ran**, not necessarily that it passed.

* **0**: no blockers. Unchanged known failures, fixes and increases in coverage alone don't block. Unsupported and skipped cases on both sides count as `not-run`.
* **1**: a passing case now fails (even an expected failure), coverage was lost, a failure changed (step, path, actual value or error), or the candidate has an unrecognized failure, including in newly covered cases.
* **2**: infrastructure error on either side (takes precedence), nothing ran on either build, or input/setup error. Input errors may produce only a diagnostic on stderr.

An adapter crash or timeout during a request is an **infrastructure error**, even on the baseline, even if both builds crash alike. Look for `error` and, when available, the `crash` signature in `before` or `after`. A process that answered `hello` can be restarted for the next case; later passes do not clear exit 2. A valid protocol rejection during a scenario is different: it can fail an assertion or match an xfail. A rejection during setup (`hello` or `reset`) blocks as infrastructure.

### Review an exception for one release

By default the strict gate above is the only verdict. To make a separate release decision, **first** inspect the strict JSON and reproduce each regression. Then pass a reviewed external JSON file with `--accepted-regressions FILE` on the same `upgrade` command. This is separate from the build `--manifest`; no exceptions are loaded automatically. It does not change scenario expectations, xfails, or ordinary runs.

For example, suppose a Swift candidate regresses on `list-increment-conflict` with the wrong list element tracked by [automerge#1847](https://github.com/automerge/automerge/issues/1847). This is an illustration, **not** a recommendation to ship it or a new Swift issue. The build identifiers below are placeholders; copy the full `baseline` and `candidate` objects from the actual report, and verify every field against the failure you reviewed.

```json
{
  "format": 1,
  "baseline": {"name":"swift", "version":"0.7.2", "revision":"BASE_REVISION"},
  "candidate": {"name":"swift-fork", "version":"CANDIDATE_VERSION", "revision":"CANDIDATE_REVISION"},
  "accept": [{
    "suite": "scenario",
    "id": "list-increment-conflict",
    "signature": {
      "status": "expected-failure",
      "step": 12,
      "operation": {"op":"check", "doc":"a", "as":"edited", "expect":{"state":{"l":{"list":[{"counter":"1"},{"str":"b"},{"str":"d"}]}}}},
      "path": "edited/state/l/list/1/str",
      "expected": {"str":"b"},
      "actual": {"counter":"1"}
    },
    "issue": "https://github.com/automerge/automerge/issues/1847",
    "reason": "Example only: this product disables list counter edits until the upstream fix."
  }]
}
```

* Only a `regression` with an assertion difference qualifies. Copy the signature fields above from `after` exactly, including the entire operation and JSON types. Omit `step` only for `fixture`. Neither adapter rejections nor infrastructure errors qualify. No exception covers lost coverage, unsupported/skipped cases, changed failures or any other transition.
* `suite` is `scenario`, `fixture`, `self`, `writer` or `reader`. For `writer` and `reader` also include `peer` in the entry: the **full build object** from `peers`, not just the name. The direction is the role of the changing build. All builds need exact names, versions and revisions. No patterns, extra fields or duplicate decisions for the same suite, ID and peer. Each entry needs an HTTPS tracking issue URL and a nonblank reason. Invalid input exits 2.
* With the file, `--json` keeps `results`, `summary` and the top-level `exitCode` **strict**. It adds `policy` with the reviewed builds, `accepted` matches, `resolved` entries (candidate now passes; remove them), and `stale` entries (wrong build, comparison not selected, different outcome or signature). Stale entries block, including when `--id` or omitted peers exclude a reviewed row. Use a file scoped to the run.
* CI gets **`policy.exitCode`**: 0 (`allowed`) if no stale entries or unaccepted blockers remain, 1 (`blocked`) otherwise, with 2 (`infrastructure-error`) still taking precedence for infrastructure or nothing run. For example, an accepted regression alone gives strict `exitCode: 1` and `policy.exitCode: 0`. Keep the report with the release decision.

## Judge one implementation

`./automerge-eval judge --adapter NAME` runs every layer against one adapter and ends with one verdict. [Add an implementation](implementing-an-adapter.md) says what it takes to pass.

## Random schedules

Pull requests replay fixed seeds, so they never fail by chance. The [random schedules workflow](../.github/workflows/random.yml) runs every generator profile on 300 new seeds each night, or 30 for `long`, whose schedules take far longer. Its job summary gives the seed range and a command for each failure, and its artifact holds the failing schedules. To run a range locally, use `tests/random.sh SEED COUNT`.

Use the same profile version, seed and key mode to reproduce a schedule. Generated JSON records that version in `source`, independently of the scenario format. For example, `generators/values.js v2 (values)` allows every writer to assign the same status ([#55](https://github.com/duncan/automerge-evals/pull/55)); `pastvalues` starts at v1 with that behavior. To reproduce an older schedule, keep its JSON (`generate --out DIR`) and use `replay PATH`. Replay runs the saved steps without regenerating them.

Older labels can be ambiguous. In particular, `values` files saved after #55 but before #67 say v1 even though they contain v2 schedules. Treat saved JSON as authoritative. The current labels also account for [block and transfer checks](https://github.com/duncan/automerge-evals/commit/f9f2031), [sync changes](https://github.com/duncan/automerge-evals/commit/8721523), [expectation labels](https://github.com/duncan/automerge-evals/commit/40ea224) in cursor, conflict and derived patch schedules, and [counter diff selection](https://github.com/duncan/automerge-evals/commit/c5ababf) in `limits`.

When steps or predictions change, bump every affected profile in [the version table](../generators/random.js), including profiles built on another generator. Review the changed schedules before updating their versioned digests in [the sample test](../tests/generator-versions.test.js). The samples catch drift, not every possible seed.

For shared keys on bindings such as Swift 0.7.2, run `./automerge-eval generate --profile values --seed 42 --count 10`. Two to four writers concurrently set the same two keys. The reader loads their merged document. Both sides independently resolve one key and exchange changes, then one resolves both keys and sends the result back for another write. The [model](../generators/values.js) checks distinct tagged candidates (`conflict-values@1`) and predicts the visible winner using the pinned reference order. Equal assignments count once in a value set. This profile does not test candidate IDs or multiplicity: the default shared-key schedules and `conflicts` still require `conflicts@1`.

Run `./automerge-eval generate --profile pastvalues --seed 42 --count 10` to add `history@1` to the same schedules. Each side reads the original merge after resolving the title, the other side’s resolution after exchanging changes, and the competing resolutions after deleting the status. After the writer sets a new status and saves, the reader reloads and checks all five earlier versions, including the one with no status. Each `at` check asserts the model’s distinct candidates and counts, and uses `same` to compare the entire original observation, including heads, hashes and dependencies. Reproducing the earlier winner is an invariant; which concurrent value wins is a separate reference prediction. Use `values` for adapters without historical reads.

The profiles add capabilities step by step: `core`, `seq` (lists, text and counters), `history`, `rich` (binary and change exchange, the default), `marks` and `spans` (blocks and `updateSpans`). `cursors`, `elements` (a list and element IDs), `blocks` (block markers around cursors) and `transfer` (two implementations that exchange changes and cursors) stand apart: a [small model](../generators/cursors.js) of text and lists predicts every value, cursor position and element ID, so they do not rely on Automerge for the answers. `sync` has a [model](../generators/sync.js) too. Its three replicas, on two implementations, send messages that cross or get lost, reconnect with saved, older or no sync states, and reopen older copies. After each complete sync both sides must agree, and in the end everyone must have every change. `conflicts` has a [model](../generators/conflicts.js) of conflicting values. Several replicas set the same map key or list item to counters, plain values or maps at once, then increment, replace and delete them. Every candidate, its operation ID and the items around it must match the model, before and after reloading. `incremental` has a [model](../generators/incremental.js) of files. Two replicas, on two implementations, append to their files, rewrite them, lose the end of a write, reopen and load each other's pieces. `limits` has a [model](../generators/limits.js) of values at the limits of each type: the integers around which the stored form grows, empty and long strings, runs of equal items, dates at both ends of the range and keys such as `a/b`. `wide` adds numbers past 2^53, so only implementations with `numeric64@1` run it. `long` has a [model](../generators/long.js) of one text and one list with hundreds of edits and up to several thousand characters, whose earlier versions are compared. `patches` [predicts nothing](../generators/patches.js). It takes schedules of other profiles, applies the patches that each merge reports, and compares older and newer versions. Shrink failures of any modelled profile with `--oracle rust` where Rust passes. Without an oracle, removing a step can make a prediction wrong and look like the same failure. After each `updateSpans`, `spans` checks that the text matches what was written. Generated schedules steer around known bugs, which have scenarios of their own. For example, `conflicts` leaves out the increments that [automerge/automerge#1829](https://github.com/automerge/automerge/issues/1829) and [automerge/automerge#1847](https://github.com/automerge/automerge/issues/1847) get wrong, and `patches` leaves out the diffs that `patch-list-winner` and `patch-restored-text` cover. The exception is `graphemes`, which is `spans` with characters of several scalars. Rust and JavaScript fail it because of [automerge/automerge#1840](https://github.com/automerge/automerge/issues/1840), so only the nightly run of the Swift fork includes it.

## Unreleased Automerge

The [Automerge head workflow](../.github/workflows/head.yml) builds the Rust and JavaScript adapters from Automerge `main` every night and runs them alone and paired with the pinned releases. Its job summary shows the README's table for head, with the exact commit in each version. It never runs on pull requests. Check the summary for build failures, direct API failures and portable differences (including unexpected passes).

To run it locally, install the nightly toolchain that Automerge uses for WebAssembly. An optional argument selects another branch, tag or full commit hash.

```sh
rustup toolchain install nightly-2026-04-25 --profile minimal --component rust-src --target wasm32-unknown-unknown
WASM_TOOLCHAIN=nightly-2026-04-25 npm run build:head -- main
npm run --silent results:head
cargo test --locked --manifest-path generated/head/rust/Cargo.toml --test incremental_patch_log
./automerge-eval run --manifest generated/head/versions.json --adapter javascript-head --id counter-candidates
```

To run just the Rust part, without installing a Wasm toolchain:

```sh
revision=$(node adapters/build-head.js main prepare) &&
  node adapters/build-head.js "$revision" rust &&
  cargo test --locked --manifest-path generated/head/rust/Cargo.toml --test incremental_patch_log
```

The nightly job resolves the upstream revision once. It runs the direct Rust test before JavaScript/Wasm setup and records its outcome in the job summary and `direct-api.md`. It attempts the JavaScript build even if the Rust adapter failed. The portable report requires both builds, not a passing direct test. A failing check still fails the job.

To finish a staged build, run `node adapters/build-head.js "$revision" javascript` with `WASM_TOOLCHAIN` set as above, then `node adapters/build-head.js "$revision" manifest` and `npm run --silent results:head`. Each successful build leaves its own metadata in `generated/head/` (`rust.json` or `javascript.json`). The combined `versions.json` requires both at the same revision. The nightly artifact includes partial metadata when only one build succeeds. Everything in `generated/head/` is Git-ignored.

A second job, on macOS, evaluates `main` of [duncan/automerge-swift](https://github.com/duncan/automerge-swift), a fork of the Swift package that builds on a newer Automerge core. The fork has its own adapter. The job also runs `transfer`, `sync`, `incremental`, `limits` and `long` between the fork and the pinned Rust and JavaScript releases. To run it locally, build all the adapters above, then run its `scripts/evals.sh` with the path to this repository.
