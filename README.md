# automerge-evals

An independent, executable behavioral contract for [Automerge](https://github.com/automerge/automerge). This project has no official affiliation or endorsement.

A replica can show the right text today and still lose a concurrent edit tomorrow. These evaluations check visible typed values, formatting, hidden conflicts, object identities, historical reads, heads and dependency edges. They also move real documents and individual changes between processes, then keep editing.

The idea is to share small, reviewable examples across languages. Maintainers can preserve regressions and investigate release changes. Independent implementers can run the same cases without linking the reference core. Upstream tests remain essential for implementation details such as patch logs, storage layout and performance.

## Try it

Use Node.js 22+ with npm. From this checkout, the JavaScript adapter and committed Rust fixtures work without a Rust toolchain.

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix adapters/javascript
./automerge-eval list
./automerge-eval run --adapter javascript
./automerge-eval fixtures run --adapter javascript
```

For the full local suite, install Rust with Cargo (native adapter tested with 1.91.1). On macOS, also install Xcode with Swift 6. SwiftPM fetches the [official Swift package](adapters/swift/README.md) and its checksummed XCFramework.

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

## Adapter coverage

The [Evaluate workflow](.github/workflows/evaluate.yml) publishes Rust and JavaScript reports on Ubuntu and macOS, plus Swift on macOS. The reports are not committed, because they would go stale. Each job shows them in its summary and saves the Markdown alongside the raw JSON in its `observations-*` artifact.

Each report counts runs involving that adapter. A Rust → JavaScript run appears in both reports, so their totals overlap. The reports separate missing capabilities from cases blocked only when paired with another adapter. The Swift report also includes direct public API observations.

To render a downloaded artifact at the matching revision, pass its extracted directory to the corresponding command.

```sh
npm run --silent report:rust -- PATH_TO_ARTIFACT
npm run --silent report:javascript -- PATH_TO_ARTIFACT
npm run --silent report:swift -- PATH_TO_MACOS_ARTIFACT
```

Omit the directory to run the full matrix for your platform after building the adapters. Each local report runs 100 seeds per schedule. CI uses ten and reuses the same results for every report.

## Results by version

Each implementation runs at its current pin, plus selected older releases. Interop pairs count every run that a build takes part in as writer or reader, across all builds, so rows overlap. A known failure counts for both sides of its pair, whichever caused it.

<!-- results:start -->
| Implementation | Version | Scenarios | Interop pairs | Fixture imports |
| --- | --- | --- | --- | --- |
| Rust | 0.13.0 | 99 passed, 2 known failures | 134 passed, 2 known failures, 8 unsupported | 18 passed |
| Rust | 0.12.0 | 96 passed, 5 known failures | 134 passed, 2 known failures, 8 unsupported | 18 passed |
| JavaScript | 3.6.0 | 85 passed, 7 known failures, 9 unsupported | 130 passed, 6 known failures, 8 unsupported | 16 passed, 2 unsupported |
| JavaScript | 3.5.0 | 81 passed, 11 known failures, 9 unsupported | 130 passed, 6 known failures, 8 unsupported | 16 passed, 2 unsupported |
| Swift | 0.7.2 | 62 passed, 4 known failures, 35 unsupported | 106 passed, 2 known failures, 36 unsupported | 15 passed, 3 unsupported |

Known failures:

* `concurrent-list` · @automerge/automerge 3.5.0 and 3.6.0: list.insertAt encodes 0 as float64 instead of int (splice_from_hydrate) ([automerge/automerge#1839](https://github.com/automerge/automerge/issues/1839))
* `conflict-values-unicode` · automerge-swift 0.7.2 getAll returns Set&lt;Value> using Swift String canonical Unicode equivalence, collapsing NFC é and NFD e\u0301 into one set element
* `counter-candidates` · @automerge/automerge 3.5.0 and 3.6.0: returns visible counter 6 before reload and 8 after save/load with unchanged heads and conflict candidates ([automerge/automerge#1829](https://github.com/automerge/automerge/issues/1829))
* `cursor-before-trailing-deleted` · Fixed in core 0.13.0. Earlier, a cursor on a deleted last character could not be resolved at past heads.
* `cursor-before-typed-earlier` · The cursor goes to the character its own was typed after, not the one before it in the text. ([automerge/automerge#1843](https://github.com/automerge/automerge/issues/1843))
* `cursor-history-shortened` · Compares the position with the current length, so a position past it makes a cursor at the end.
* `cursor-trailing-deleted` · Fixed in core 0.13.0. Earlier, a cursor on a deleted last character could not be resolved at past heads.
* `deleted-anchor` · @automerge/automerge 3.5.0 and 3.6.0: list.insertAt encodes 0 as float64 instead of int (splice_from_hydrate) ([automerge/automerge#1839](https://github.com/automerge/automerge/issues/1839))
* `interleaved-actors` · automerge-swift 0.7.2 (automerge 0.7.2) panics with MissingOps in Document.forkAt(heads:) after interleaved actor writes
* `list-counter-conflict` · @automerge/automerge 3.5.0 and 3.6.0: returns visible list counter 5 before reload and 8 after save/load with unchanged heads and conflict candidates ([automerge/automerge#1829](https://github.com/automerge/automerge/issues/1829))
* `list-integer-types` · @automerge/automerge 3.5.0 and 3.6.0: list.insertAt encodes 0 and -1 as float64 instead of int ([automerge/automerge#1839](https://github.com/automerge/automerge/issues/1839))
* `list-resolve` · @automerge/automerge 3.5.0: view at earlier heads omits conflicts that a later edit resolved. Fixed in 3.6.0
* `mixed-increment` · @automerge/automerge 3.5.0 and 3.6.0: returns visible counter 5 before reload and 15 after save/load with unchanged heads and conflict candidates ([automerge/automerge#1829](https://github.com/automerge/automerge/issues/1829))
* `update-spans-graphemes` · updateSpans deletes one scalar for each grapheme it removes, so text stays behind and later edits in the same call are misplaced ([automerge/automerge#1840](https://github.com/automerge/automerge/issues/1840))
* `update-spans-shorten-parents` · Core 0.12.0 removes the first parents rather than the last when updateSpans shortens the list; fixed in 0.13.0
<!-- results:end -->

Rust and JavaScript share core source, so their agreement is not independent evidence. On macOS, `npm run results` rebuilds this table from the built adapters, and CI checks that it is current.

[Binary format rules](docs/binary-format.md) compares the same builds with Automerge's published draft of its file format.

### Unreleased Automerge

The [Automerge head workflow](.github/workflows/head.yml) builds the Rust and JavaScript adapters from Automerge `main` every night and runs them alone and paired with the pinned releases. Its job summary shows this table for head, with the exact commit in each version. It never runs on pull requests. A failure means that head behaves differently from the releases, or that a known failure is fixed.

To run it locally, install the nightly toolchain that Automerge uses for WebAssembly. An optional argument selects another branch, tag or full commit hash.

```sh
rustup toolchain install nightly-2026-04-25 --profile minimal --component rust-src --target wasm32-unknown-unknown
WASM_TOOLCHAIN=nightly-2026-04-25 npm run build:head -- main
npm run --silent results:head
./automerge-eval run --manifest head/versions.json --adapter javascript-head --id counter-candidates
```

Everything it builds goes in `head/`, which Git ignores.

A second job, on macOS, evaluates `main` of [duncan/automerge-swift](https://github.com/duncan/automerge-swift), a fork of the Swift package that builds on a newer Automerge core. The fork has its own adapter. To run it locally, build all the adapters above, then run its `scripts/evals.sh` with the path to this repository.

### Random schedules

Pull requests replay fixed seeds, so they never fail by chance. The [random schedules workflow](.github/workflows/random.yml) runs every generator profile on 300 new seeds each night. Its job summary gives the seed range and a command for each failure, and its artifact holds the failing schedules. To run a range locally, use `tests/random.sh SEED COUNT`.

The profiles add capabilities step by step: `core`, `seq` (lists, text and counters), `history`, `rich` (binary and change exchange), `marks` and `spans` (blocks and `updateSpans`). `cursors` and `elements` stand apart: a [small model](generators/cursors.js) of text and lists predicts every value, cursor position and element ID, so they do not rely on Automerge for the answers. Shrink their failures with `--oracle rust` where Rust passes. Without an oracle, removing a step can make a prediction wrong and look like the same failure. After each `updateSpans`, `spans` checks that the text matches what was written. Generated schedules steer around known bugs, which have scenarios of their own. The exception is `graphemes`, which is `spans` with characters of several scalars. Rust and JavaScript fail it because of [automerge/automerge#1840](https://github.com/automerge/automerge/issues/1840), so only the nightly run of the Swift fork includes it.

## Investigate a difference

```sh
./automerge-eval run --adapter rust --id queued-tail
./automerge-eval run --all --oracle rust
./automerge-eval interop --pair javascript,rust --id offline-markdown
./automerge-eval generate --seed 42 --out generated
./automerge-eval generate --profile seq --seed 42 --count 10 --oracle rust
./automerge-eval replay generated/generated-42.json --pair rust,javascript
./automerge-eval shrink failures/generated-42.json --adapter javascript --oracle rust
./automerge-eval run --all --json > before.json
# After changing the pins and rebuilding, retain the same adapter names.
./automerge-eval run --all --json > after.json
./automerge-eval compare before.json after.json
```

`run` selects single-adapter cases. `interop` and `generate` exercise ordered pairs including self-pairs. The default is all current adapters for this OS. Add `--versions` to include the older [pinned builds](versions.json), or name one, as in `--adapter javascript-3.5.0`. macOS includes Swift. Other platforms run Rust and JavaScript. Generated failures go to `failures/`. Prefer `shrink ... --oracle rust` whenever an oracle is available so reductions keep the oracle passing; standalone shrinking without an oracle preserves the exact failure diff/rejection but cannot independently guarantee that a reduced scenario remains semantically valid. Use `--json` for full observations and reproduction commands. Exit 1 indicates a failure, infrastructure error or report difference. Usage and input errors exit 2. Each failed expectation states its [basis](docs/architecture.md#what-counts-as-evidence) and source, so you can tell a broken invariant from a changed observation. Unsupported, skipped and expected failures have distinct counts and never contribute to passes. CI checks the known unsupported set separately.

## Current scope

[117 hand-authored scenarios](scenarios) include [upstream regression and interoperability cases](docs/upstream-candidates.md), a [14-rung atomic binary ladder](docs/binary-ladder.md), scalar-index Unicode edits, rich text marks and blocks, cursors and element IDs, offline Markdown collaboration, duplicate and reordered delivery, static upstream binary fixtures, a rejected unknown chunk and a release-sensitive dependency chain. [Binding observations](docs/results.md) record behavior that the pass counts do not show.

[The pins](versions.json) include native Rust 0.13.0 and JavaScript 3.6.0 via its public API. These two use the same Rust core source. JavaScript lacks four capabilities in this harness: full numeric fidelity, text object identity directly inside a list, cursors on lists and element IDs. The macOS [Swift adapter](adapters/swift/README.md) uses unmodified upstream Automerge Swift 0.7.2. Its public API exposes conflict values without the scalar operation IDs required by `conflicts@1`. Patches, streaming incremental files, network sync, experimental extensions and performance measurement are [future work](docs/roadmap.md).

## Contribute

* [Write an evaluation](docs/writing-evals.md) with a source and an explicit basis for its assertions. Start with [overlapping deletion](scenarios/text/overlap.json) or [a return trip](scenarios/interop/document-return.json).
* [Implement an adapter](docs/implementing-an-adapter.md) speaking [JSON Lines v2](docs/protocol.md). The runner's only runtime dependency outside Node is a JSON Schema validator and its dependencies.
* Read the [research](docs/research.md), [architecture](docs/architecture.md) and [contribution guide](CONTRIBUTING.md) before changing contracts or regenerating reference fixtures.

[MIT license](LICENSE). See [NOTICE](NOTICE) for upstream Automerge attribution.
