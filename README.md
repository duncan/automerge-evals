# automerge-evals

Small, runnable cases that check whether [Automerge](https://github.com/automerge/automerge) implementations agree. Adapters exist for Rust, JavaScript and Swift, and more can be added. They look past the visible text, at types, conflicts, formatting, cursors, history, sync and what survives a save. A replica can look right today and still lose a concurrent edit tomorrow.

This is an independent project, not currently affiliated with or endorsed by Automerge. I'd be happy for the Automerge project to adopt it, in whole or in part. Or not.

## Results by version

<!-- results:start -->
| Implementation | Version | Scenarios | Fixture imports |
| --- | --- | --- | --- |
| Rust | 0.13.0 | 235 passed, 18 known failures | 18 passed |
| Rust | 0.12.0 | 229 passed, 24 known failures | 18 passed |
| JavaScript | 3.6.0 | 179 passed, 27 known failures, 47 unsupported | 16 passed, 2 unsupported |
| JavaScript | 3.5.0 | 164 passed, 37 known failures, 52 unsupported | 16 passed, 2 unsupported |
| Swift | 0.7.2 | 107 passed, 20 known failures, 126 unsupported | 15 passed, 3 unsupported |

Interop, with the build that writes in each row and the one that reads in each column:

|  | Rust 0.13.0 | Rust 0.12.0 | JavaScript 3.6.0 | JavaScript 3.5.0 | Swift 0.7.2 |
| --- | --- | --- | --- | --- | --- |
| **Rust 0.13.0** | 24 passed | 24 passed | 24 passed | 22 passed, 1 known failure, 1 unsupported | 16 passed, 8 unsupported |
| **Rust 0.12.0** | 24 passed | 24 passed | 24 passed | 22 passed, 1 known failure, 1 unsupported | 16 passed, 8 unsupported |
| **JavaScript 3.6.0** | 23 passed, 1 known failure | 23 passed, 1 known failure | 23 passed, 1 known failure | 21 passed, 2 known failures, 1 unsupported | 15 passed, 1 known failure, 8 unsupported |
| **JavaScript 3.5.0** | 22 passed, 1 known failure, 1 unsupported | 22 passed, 1 known failure, 1 unsupported | 22 passed, 1 known failure, 1 unsupported | 21 passed, 2 known failures, 1 unsupported | 15 passed, 1 known failure, 8 unsupported |
| **Swift 0.7.2** | 16 passed, 8 unsupported | 16 passed, 8 unsupported | 16 passed, 8 unsupported | 15 passed, 1 known failure, 8 unsupported | 16 passed, 8 unsupported |
<!-- results:end -->

* **Known failures** are differences with a known explanation, including bugs already fixed in newer releases. [The full list](docs/results.md#known-failures) gives the reason for each.
* **Unsupported** means that the public API lacks something the case needs. It is not a bug, and never counts as a pass. Swift 0.7.2, for example, has no spans and does not give operation IDs for conflicts.
* **Interop** runs the same cases for each writer and reader. One implementation makes the changes, files or messages, and the other takes them in.

All three implementations tested use Automerge's Rust core, so similar behavior is expected. Differences can still appear in the code that wraps it, as they do in the current Swift package, which doesn't yet offer everything the core does.

[Binary format rules](docs/binary-format.md) compares the same builds with 33 rules from Automerge's format draft. Nightly runs test Automerge `main` and new random schedules, and publish a [Swift upgrade review](docs/swift-readiness.md#nightly-publication) with downloadable evidence, including a separate [Swift and Rust checkpoint gate](docs/swift-checkpoints.md).

## What it has found

I reported these, and they are open upstream. Where there is a case here, I've linked it below.

| What happens | Seen in | Report | Case |
| --- | --- | --- | --- |
| 0 and negative integers inserted in a list become floats | JavaScript | [automerge#1839](https://github.com/automerge/automerge/issues/1839), [PR #1871](https://github.com/automerge/automerge/pull/1871) | [list-integer-types](scenarios/interop/list-integer-types.json) |
| `updateSpans` leaves part of an emoji behind | Rust, JavaScript | [automerge#1840](https://github.com/automerge/automerge/issues/1840) | [update-spans-graphemes](scenarios/rich-text/update-spans-graphemes.json) |
| With UTF-8 indexing, `update_spans` misplaces edits and marks after a block marker | Rust | [automerge#1842](https://github.com/automerge/automerge/issues/1842) | [utf8-update-spans-block](scenarios/rich-text/utf8-update-spans-block.json), [utf8-patch-block-removed](scenarios/patches/utf8-patch-block-removed.json) |
| A `before` cursor on a deleted character doesn't go where the docs say. Which rule is intended is an open question | Rust, JavaScript | [automerge#1843](https://github.com/automerge/automerge/issues/1843) | [cursor-before-typed-earlier](scenarios/cursors/cursor-before-typed-earlier.json), [cursor-before-concurrent-sibling](scenarios/cursors/cursor-before-concurrent-sibling.json) |
| A change with an unknown column makes the saved document unloadable | Rust, JavaScript | [automerge#1844](https://github.com/automerge/automerge/issues/1844) | [`unknown-column`](docs/binary-format.md) |
| A loaded file can show a value that none of its changes contains | All | [automerge#1845](https://github.com/automerge/automerge/issues/1845), [PR #1867](https://github.com/automerge/automerge/pull/1867) | [`operation-has-change`](docs/binary-format.md) |
| `updateSpans` at a past version undoes later edits, or throws | Rust, JavaScript | [automerge#1802](https://github.com/automerge/automerge/issues/1802) | [edit-at-spans-deleted](scenarios/rich-text/edit-at-spans-deleted.json), [edit-at-spans-appended](scenarios/rich-text/edit-at-spans-appended.json) |
| After an increment resolves a conflict in a list, later edits reach the wrong item | Rust, JavaScript | [automerge#1847](https://github.com/automerge/automerge/issues/1847) | [list-increment-conflict](scenarios/regressions/list-increment-conflict.json) |
| `diff` can give a losing value for a conflicted list item | All | [automerge#1848](https://github.com/automerge/automerge/issues/1848) | [patch-list-winner](scenarios/patches/patch-list-winner.json) |
| Applying a change with a corrupted checksum succeeds | Rust, JavaScript | [automerge#1849](https://github.com/automerge/automerge/issues/1849), [PR #1866](https://github.com/automerge/automerge/pull/1866) | [apply-damaged-change](scenarios/persistence/apply-damaged-change.json) |
| After a `changeAt` callback throws, the next edit is made at the past version; a no-op `changeAt` leaks round-trip patches | JavaScript | [automerge#1850](https://github.com/automerge/automerge/issues/1850) | [edit-at-rejected](scenarios/history/edit-at-rejected.json), [edit-at-noop-patches](scenarios/history/edit-at-noop-patches.json) |
| When a batch of counter increments sums to more than `i64::MAX`, debug builds panic and release builds can produce the wrong patch | Rust 0.13.0 | [automerge#1851](https://github.com/automerge/automerge/issues/1851) | None yet |
| At or beyond the safe integer boundary, a counter can reject a local increment or a concurrent merge | JavaScript | [automerge#1852](https://github.com/automerge/automerge/issues/1852), [PR #1870](https://github.com/automerge/automerge/pull/1870) | [counter-max-safe-integer](scenarios/regressions/counter-max-safe-integer.json), [counter-beyond-safe-local](scenarios/regressions/counter-beyond-safe-local.json), [counter-beyond-safe-merge](scenarios/regressions/counter-beyond-safe-merge.json) |
| An `inc` patch can round the change in a counter even when both totals are safe integers | JavaScript | [automerge#1869](https://github.com/automerge/automerge/issues/1869) | [patch-counter-rounded](scenarios/patches/patch-counter-rounded.json) |
| The format draft and Automerge treat unknown actions and invalid UTF-8 differently | All | [automerge-binary-format-spec#6](https://github.com/automerge/automerge-binary-format-spec/issues/6) | [`unknown-action`, `invalid-utf8`](docs/binary-format.md) |

### Reported by others

Other people found and reported these first. Where there is a case here, it supports their report.

| What happens | Seen in | Report | Case |
| --- | --- | --- | --- |
| Incrementing a conflicted counter shows one value now and another after a reload | JavaScript | [automerge#1829](https://github.com/automerge/automerge/issues/1829) | [counter-candidates](scenarios/regressions/counter-candidates.json) |
| After some merges, a deleted value stays visible instead of the one that survives | JavaScript 3.5.0, Rust 0.12.0, Swift | [automerge#1745](https://github.com/automerge/automerge/issues/1745) | [patch-surviving-value](scenarios/patches/patch-surviving-value.json) |
| Loading a damaged file into an empty document drops the valid changes before the damage | All | [automerge#1590](https://github.com/automerge/automerge/issues/1590) | [incremental-cut-short-empty](scenarios/persistence/incremental-cut-short-empty.json) |
| A bad dependency index in a file causes a panic | All | [automerge#1714](https://github.com/automerge/automerge/pull/1714) | [`dependency-bounds`](docs/binary-format.md) |
| Text typed beside a mark at the same time can join it, whatever its expand setting | Rust, JavaScript | [automerge#1649](https://github.com/automerge/automerge/issues/1649) | [mark-concurrent-start](scenarios/rich-text/mark-concurrent-start.json), [mark-concurrent-end](scenarios/rich-text/mark-concurrent-end.json) |
| Text typed where a bold, linked character was deleted becomes bold | Rust, JavaScript | [automerge#1650](https://github.com/automerge/automerge/issues/1650) | [mark-deleted-typing](scenarios/rich-text/mark-deleted-typing.json) |
| Editing a text whose key contains a slash can change a different text | JavaScript | [automerge#1740](https://github.com/automerge/automerge/issues/1740) | [text-slash-key](scenarios/text/text-slash-key.json) |
| Malformed cursor text, such as an empty string, causes a panic | Rust, JavaScript | [automerge#1424](https://github.com/automerge/automerge/pull/1424), which also fixes it | None yet |

## Why a set of evals

This started with wanting to bring [automerge-swift](https://github.com/automerge/automerge-swift) fully up to date. The upstream repository is quiet, so I'm working in [my own fork](https://github.com/duncan/automerge-swift), where I can move quickly without burying the existing community in work. Anything in my fork is welcome to be taken upstream.

Moving quickly needs a reliable way to tell whether an implementation still behaves like Automerge. Evals matter more and more as AI agents write more of our software: they give an agent a clear target to work against and a way to verify its own work.

That is useful well beyond one Swift package. As code gets easier to write, a shared definition of correct behavior becomes more valuable, and it makes more than one implementation practical.

## Try it

You need Node.js 22 or later. The JavaScript cases don't need Rust.

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix adapters/javascript
./automerge-eval run --adapter javascript
```

To run a single case:

```sh
./automerge-eval run --adapter javascript --id counter-candidates
```

[Running the evals](docs/running.md) covers Rust, Swift, unreleased Automerge, random schedules and investigating a difference. The [Swift upgrade review](docs/swift-readiness.md) brings saved results together in a read-only Markdown report.

## How it works

Each [scenario](scenarios) is a JSON file with steps and expected results, and says where each expectation comes from. A small adapter for each implementation carries out the steps through its public API, over [JSON Lines](docs/protocol.md). The 277 scenarios include cases ported from Automerge's own tests, with [their sources](docs/upstream-candidates.md).

Portable scenarios check behavior and interoperability through the APIs each adapter uses. Direct API tests check paths the adapter may never take. For example, Rust’s `AutoCommit` can report a complete diff even if a direct `PatchLog` misses changes. The [portable scenario](scenarios/patches/patch-load-into-empty.json) and the [direct Rust test](adapters/rust/tests/incremental_patch_log.rs) both replay patches, but neither replaces the other.

Before an implementation can write changes, the separate [read-only checkpoint](docs/read-checkpoint.md) checks a narrow import profile. The [bounded exchange](docs/exchange.md) checks a new change through two peers and back. The [register checkpoint](docs/registers.md) checks concurrent assignments, conflicts and deletion by operation ID. [Register documents](docs/register-documents.md) tests those histories across fresh loads and subsequent edits. [Repeat puts](docs/repeat-put.md) distinguish retaining a winner from creating a new assignment. [Generated register histories](docs/register-histories.md) check overlapping deliveries and convergence across three live replicas. [Nested maps](docs/nested-maps.md) check object identity when parents conflict or disappear. [Map documents](docs/map-documents.md) check those identities across fresh loads and subsequent edits. [List changes](docs/list-changes.md) check insertion order and item identity after concurrent edits. [List documents](docs/list-documents.md) check whether empty slots and their descendants survive fresh loads. [Counter changes](docs/counter-changes.md) distinguish local counter edits from fresh receipt under mixed conflicts. [Counter documents](docs/counter-documents.md) check the original bases and increments across fresh loads. [List counters](docs/list-counter-changes.md) check which slot the edit after an increment reaches. [List counter documents](docs/list-counter-documents.md) check six standalone saves and the next edit after reload. [Compressed documents](docs/compressed-documents.md) check raw DEFLATE on both reads and saves. [Text documents](docs/text-documents.md) check edits after standalone saves, including deleted anchors. [Text splices](docs/text-splices.md) check Unicode scalar edits, invisible anchors and post-merge character identity. [Text groups](docs/text-groups.md) check several splices in one change, including letters typed and erased before anyone saw them. [Text group documents](docs/text-group-documents.md) check those changes after standalone saves. [Compressed changes](docs/compressed-changes.md) separate change identity from the writer’s choice of carrier. For writers, [14 small files](docs/binary-ladder.md) each add one feature. The [adapter judge](docs/implementing-an-adapter.md) runs the broader behavioral checks. They don't replace Automerge's own tests, and they don't measure speed.

The [marked text reader](docs/mark-read.md) checks fixed changes, ranges and spans without asking the reader to write an edit. `root-text-mark-read@1` is a separate read-only capability. [Marked documents](docs/mark-documents.md) adds `root-text-mark-documents@1` for standalone loads and continued delivery. [Typing in existing marks](docs/mark-splices.md) adds `root-text-mark-splices@1` for ordinary scalar splices, not formatting edits. [Explicit mark and unmark requests](docs/mark-writes.md) add `root-text-mark-writes@1` to those read and splice capabilities. [Groups of marks and splices](docs/mark-groups.md) add `root-text-mark-groups@1` to those three for several such edits in one change. [Marked saves](docs/mark-saves.md) combine the read, splice and write capabilities with standalone loads and `root-text-mark-saves@1`. [Mark group documents](docs/mark-group-documents.md) check those groups after standalone saves, with `root-text-mark-group-documents@1`.

## If you work on Automerge

Thank you. It's a great library.

These evals are meant to help. They aim to be a shared source of behavioral tests, which are quickly becoming one of the most important kinds of testing as more software is written with AI.

Bugs found here are reported upstream. Each report is meant to stand on its own, with a short snippet and no need to run anything from this project.

If an expectation here is wrong, please [open an issue](https://github.com/duncan/automerge-evals/issues). That is the most useful correction I can get.

## Credits and AI disclosure

This is an AI-forward project, built primarily with Claude, GPT and Gemini, with a human in the loop. All findings are reproduced, and reviewed by a human, before being reported.

## Contribute

[Write an evaluation](docs/writing-evals.md), [add an adapter](docs/implementing-an-adapter.md), or read the [contribution guide](CONTRIBUTING.md). The [architecture](docs/architecture.md), [research](docs/research.md) and [roadmap](docs/roadmap.md) explain the choices so far.

[MIT license](LICENSE). See [NOTICE](NOTICE) for upstream Automerge attribution.
