# automerge-evals

An independent, executable behavioral contract for [Automerge](https://github.com/automerge/automerge). This project has no official affiliation or endorsement.

A replica can show the right text today and still lose a concurrent edit tomorrow. These evaluations check visible typed values, hidden conflicts, object identities, historical reads, heads and dependency edges. They also move real documents and individual changes between processes, then keep editing.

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
```

The executable is also available as `node automerge-eval`. No global installation is needed. The runner never builds an adapter or refreshes an expectation on your behalf.

## Swift coverage

[Read the Swift report](docs/swift-coverage.md) or run `npm run --silent report:swift` on macOS after building all three adapters. The report lists passing cases, missing capabilities and direct API observations. The standard generator requires conflict operation IDs. The separate `--disjoint` schedule gives each writer its own scalar key so adapters without those IDs can exercise concurrent text, lists, counters and round trips.

## Investigate a difference

```sh
./automerge-eval run --adapter rust --id queued-tail
./automerge-eval interop --pair javascript,rust --id offline-markdown
./automerge-eval generate --seed 42 --out generated
./automerge-eval replay generated/generated-42.json --pair rust,javascript
./automerge-eval run --all --json > before.json
# After changing the pins and rebuilding, retain the same adapter names.
./automerge-eval run --all --json > after.json
./automerge-eval compare before.json after.json
```

`run` selects single-adapter cases. `interop` and `generate` exercise ordered pairs including self-pairs. The default is all configured adapters for this OS. macOS includes Swift. Other platforms run Rust and JavaScript. Generated failures go to `failures/`. Use `--json` for full observations and reproduction commands. Exit 1 indicates a failure, infrastructure error or report difference. Usage and input errors exit 2. Unsupported, skipped and expected failures have distinct counts and never contribute to passes. CI checks the known unsupported set separately.

## Current scope

[43 hand-authored scenarios](scenarios) include four upstream regression ports, scalar-index Unicode edits, offline Markdown collaboration, duplicate and reordered delivery, a rejected unknown chunk and a release-sensitive dependency chain. [Local results](docs/results.md) cover all nine pairings, four committed fixtures, 100 seeds and a previous JS release.

[The pins](versions.json) include native Rust 0.13.0 and JavaScript 3.6.0 via its public API. These two use the same Rust core source. JavaScript lacks two capabilities in this harness, full numeric fidelity and text object identity directly inside a list. The macOS [Swift adapter](adapters/swift/README.md) uses unmodified upstream Automerge Swift 0.7.2. Its public API exposes conflict values without the scalar operation IDs required by `conflicts@1`. Cursors, rich text, patches, streaming incremental files, network sync, experimental extensions and performance measurement are [future work](docs/roadmap.md).

## Contribute

* [Write an evaluation](docs/writing-evals.md) with a source and an explicit basis for its assertions. Start with [overlapping deletion](scenarios/text/overlap.json) or [a return trip](scenarios/interop/document-return.json).
* [Implement an adapter](docs/implementing-an-adapter.md) speaking [JSON Lines v1](docs/protocol.md). The runner's only runtime dependency outside Node is a JSON Schema validator and its dependencies.
* Read the [research](docs/research.md), [architecture](docs/architecture.md) and [contribution guide](CONTRIBUTING.md) before changing contracts or regenerating reference fixtures.

[MIT license](LICENSE). See [NOTICE](NOTICE) for upstream Automerge attribution.
