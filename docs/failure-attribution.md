# Comparing failure evidence

Does a failure after an upgrade look like one already seen in a pinned build? This report compares **observations**, not root causes. It doesn't run adapters, modify `upgrade` results, or decide whether to release. It reads [upgrade JSON](running.md) from the same evals checkout. Use trusted artifacts: format 1 identifies builds by manifest metadata but doesn't attest binaries or record the evals revision or a digest of every step. Keep the revision and manifests with the reports.

## Try it with pinned releases

After [building the adapters](running.md), run these from the repository root on macOS. A regression makes `upgrade` exit 1 **and still write a valid report**. Keep those reports. Don't use the attribution command's exit status as an upgrade verdict.

```sh
mkdir -p generated
for name in rust javascript; do
  ./automerge-eval upgrade --baseline swift --candidate "$name" \
    --id list-increment-conflict --json > "generated/$name.json" || test "$?" = 1 || exit 2
done
node runner/failure-attribution.js generated/rust.json generated/javascript.json
```

The first file is the target. Each subsequent file supplies **only its candidate** as a reference; its baseline need not be the same as the target's. To compare against an older release, make it the candidate in that reference file. Each reference candidate's name, version and revision must match [versions.json](../versions.json). All participants need revisions. Invalid comparison identities, inconsistent results, duplicate rows or repeated reference candidates are errors (exit 2). The optional policy field isn't used.

To investigate a Swift fork, use its [separate build and manifest](running.md) as the target instead:

```sh
./automerge-eval upgrade --baseline swift --candidate swift-fork \
  --manifest generated/head/automerge-swift/Evals/.build/versions.json \
  --id list-increment-conflict --json > generated/fork.json || test "$?" = 1 || exit 2
node runner/failure-attribution.js generated/fork.json generated/rust.json generated/javascript.json
```

## Reading a finding

`findings` contains only target rows whose candidate outcome (`to`) is `failed` or `expected-failure`. It keeps the original transition and both sides, including reproduction commands. An empty list says nothing about coverage or infrastructure: consult the original reports for unsupported, skipped, infrastructure-error and unexpected-pass outcomes. A broken baseline cannot establish a regression, even if the candidate produced a comparable assertion.

Each `evidence` entry identifies the reference build and, when available, the candidate result. `comparison` means:

* `missing-row` or `different-peer`: no comparison for this ID, suite and fixed peer. Scenario and fixture, self-interop, writer and reader are separate. Use the same `--peer` names, versions and revisions.
* `same-revision`: a repeat of the target candidate revision, not corroboration. `repeatsBaselineRevision` separately flags reuse of the target baseline revision. Even distinct builds can share code and assumptions.
* `no-reference-failure`: check `outcome`; unsupported is not a pass. `non-assertion` means at least one failure was a rejection, not a structured difference. Identical diagnostics can reflect adapter limitations.
* `signature-match` or `different-signature`: compare step (absent for fixture imports), operation, assertion path, expected and actual JSON values, seed, basis and source exactly. Ignore object key order, not string spelling or type. Reasons, xfail status and issue links aren't evidence of equality.

`cause` stays `unresolved`. A match suggests where to investigate next, not which layer failed. Check the scenario expectation and adapter conversion, then reproduce through the public APIs and isolate the relevant change. A different first failing check doesn't exclude a shared cause.

## Observed example: list-increment-conflict

On evals `0257ad140521e871b76c1572baa283182e0543bc`, the [scenario](../scenarios/regressions/list-increment-conflict.json) passed on Swift 0.7.2 (`aa45d17ac92cef2b8ded63b47e65a28dc85e3418`). The following are actual macOS runs, not synthetic fixtures. The [Swift fork](https://github.com/duncan/automerge-swift/tree/4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6) was built from an isolated archive with its locked Rust library and Evals adapter.

| Build | First difference | Compared with fork |
| --- | --- | --- |
| Swift fork `4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6` | Step 12, `edited/state/l/list/1/str`: expected `{"str":"b"}`, got `{"counter":"1"}` | Target: regression |
| Rust 0.13.0 `5d528e77734afda035495be74805fbf32004ee8f` | Same step, path and values | `signature-match` |
| JavaScript 3.6.0 `bc2d09ef52672fc7b1453d249c2995e9345ea381` | Step 15, `reloaded/state/l/list/1/str`: expected `"b"`, got `"c"` | `different-signature` |

All three failures link to [automerge#1847](https://github.com/automerge/automerge/issues/1847). The [fork's lockfile](https://github.com/duncan/automerge-swift/blob/4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6/rust/Cargo.lock) pins Automerge 0.13.0. That makes a shared core issue worth investigating, but the match doesn't prove it and the JavaScript difference doesn't rule it out. Each upgrade from Swift 0.7.2 still exited 1.
