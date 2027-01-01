# Known failures and observations

Why each known failure happens, and behavior that the pass counts do not show. For current counts, see the [results by version](../README.md#results-by-version) and the reports in each [Evaluate run](../.github/workflows/evaluate.yml).

## Known failures

Differences that a scenario expects from a particular build. If one starts to pass, the run fails until its entry is removed. On macOS, `npm run results` rewrites this list and the README tables, and CI checks that both are current.

<!-- results:start -->
* `apply-damaged-change` · Change::from_bytes skips the chunk checksum check, so applying a damaged change succeeds. ([automerge/automerge#1849](https://github.com/automerge/automerge/issues/1849))
* `change-date-before-double` · Swift takes the time of a change as a Date, which counts from 2001 in a Double and rounds this time
* `change-date-past-double` · Swift takes the time of a change as a Date, whose Double rounds this time
* `change-dates-extreme` · Swift 0.7.2 takes the time of a change as a Date, whose Double cannot hold the largest Int64, and stops the process if asked to
* `change-message-empty` · An empty message stays in the document that made it, and is missing where the same change is applied
* `concurrent-list` · @automerge/automerge 3.5.0 and 3.6.0: list.insertAt encodes 0 as float64 instead of int (splice_from_hydrate) ([automerge/automerge#1839](https://github.com/automerge/automerge/issues/1839))
* `conflict-values-unicode` · automerge-swift 0.7.2 getAll returns Set&lt;Value> using Swift String canonical Unicode equivalence, collapsing NFC é and NFD e\u0301 into one set element
* `counter-beyond-safe-local` · Incrementing a reloaded list counter below Number.MIN_SAFE_INTEGER mixes a BigInt value with a number delta. ([automerge/automerge#1852](https://github.com/automerge/automerge/issues/1852))
* `counter-beyond-safe-merge` · Merging a decrement into a counter above Number.MAX_SAFE_INTEGER rejects its BigInt value. ([automerge/automerge#1852](https://github.com/automerge/automerge/issues/1852))
* `counter-candidates` · @automerge/automerge 3.5.0 and 3.6.0: returns visible counter 6 before reload and 8 after save/load with unchanged heads and conflict candidates ([automerge/automerge#1829](https://github.com/automerge/automerge/issues/1829))
* `counter-max-safe-integer` · A counter incremented to Number.MAX_SAFE_INTEGER becomes a BigInt in JS, so merging another increment throws. ([automerge/automerge#1852](https://github.com/automerge/automerge/issues/1852))
* `cursor-before-concurrent-sibling` · The cursor jumps past the concurrent sibling inserted before it, even though that sibling was visible when the cursor was created. ([automerge/automerge#1843](https://github.com/automerge/automerge/issues/1843))
* `cursor-before-trailing-deleted` · Fixed in core 0.13.0. Earlier, a cursor on a deleted last character could not be resolved at past heads.
* `cursor-before-typed-earlier` · The cursor goes to the character its own was typed after, not the one before it in the text. ([automerge/automerge#1843](https://github.com/automerge/automerge/issues/1843))
* `cursor-history-shortened` · Compares the position with the current length, so a position past it makes a cursor at the end.
* `cursor-trailing-deleted` · Fixed in core 0.13.0. Earlier, a cursor on a deleted last character could not be resolved at past heads.
* `deleted-anchor` · @automerge/automerge 3.5.0 and 3.6.0: list.insertAt encodes 0 as float64 instead of int (splice_from_hydrate) ([automerge/automerge#1839](https://github.com/automerge/automerge/issues/1839))
* `edit-at-deleted-object` · A.marks ignores that a document comes from A.view, and fails if the text no longer exists
* `edit-at-noop-patches` · A no-op changeAt skips commitWithPatch, leaving isolate/integrate diffs in the PatchLog that leak into the next patch-observing call. ([automerge/automerge#1850](https://github.com/automerge/automerge/issues/1850))
* `edit-at-rejected` · A failed changeAt leaves the document reporting the past version's heads, so the next edit starts from there. ([automerge/automerge#1850](https://github.com/automerge/automerge/issues/1850))
* `edit-at-spans-appended` · updateSpans at a past version compares with the current text, so its positions are past the end of the earlier text. ([automerge/automerge#1802](https://github.com/automerge/automerge/issues/1802))
* `edit-at-spans-block` · updateSpans at a past version compares with the current text, so it looks for the block where it is now. ([automerge/automerge#1802](https://github.com/automerge/automerge/issues/1802))
* `edit-at-spans-deleted` · updateSpans at a past version compares with the current text, so it writes the deleted text back. ([automerge/automerge#1802](https://github.com/automerge/automerge/issues/1802))
* `edit-at-spans-marked` · updateSpans at a past version compares with the current marks, so it removes a mark that it could not see. ([automerge/automerge#1802](https://github.com/automerge/automerge/issues/1802))
* `edit-at-spans-unmarked` · updateSpans at a past version compares with the current marks, so it adds the removed mark again. ([automerge/automerge#1802](https://github.com/automerge/automerge/issues/1802))
* `incremental-cut-short-empty` · Loading into an empty document keeps only the first chunk when a later one is damaged ([automerge/automerge#1590](https://github.com/automerge/automerge/issues/1590))
* `interleaved-actors` · automerge-swift 0.7.2 (automerge 0.7.2) panics with MissingOps in Document.forkAt(heads:) after interleaved actor writes
* `list-counter-conflict` · @automerge/automerge 3.5.0 and 3.6.0: returns visible list counter 5 before reload and 8 after save/load with unchanged heads and conflict candidates ([automerge/automerge#1829](https://github.com/automerge/automerge/issues/1829))
* `list-increment-conflict` · An increment that removes a conflicting plain value marks two counters as current, so the item counts twice until a reload and later edits reach the wrong item ([automerge/automerge#1847](https://github.com/automerge/automerge/issues/1847))
* `list-integer-types` · @automerge/automerge 3.5.0 and 3.6.0: list.insertAt encodes 0 and -1 as float64 instead of int ([automerge/automerge#1839](https://github.com/automerge/automerge/issues/1839))
* `list-resolve` · @automerge/automerge 3.5.0: view at earlier heads omits conflicts that a later edit resolved. Fixed in 3.6.0
* `mark-concurrent-end` · A mark can cover text typed beside it at the same time, whatever its expand setting ([automerge/automerge#1649](https://github.com/automerge/automerge/issues/1649))
* `mark-concurrent-start` · A mark can cover text typed beside it at the same time, whatever its expand setting ([automerge/automerge#1649](https://github.com/automerge/automerge/issues/1649))
* `mark-deleted-typing` · Text typed where a bold, linked character was deleted becomes bold ([automerge/automerge#1650](https://github.com/automerge/automerge/issues/1650))
* `mark-history` · A.marks ignores that a document comes from A.view, and reads the current marks
* `mixed-increment` · @automerge/automerge 3.5.0 and 3.6.0: returns visible counter 5 before reload and 15 after save/load with unchanged heads and conflict candidates ([automerge/automerge#1829](https://github.com/automerge/automerge/issues/1829))
* `past-after-merge` · Reading a loaded document at a past version panics after some merges ([automerge/automerge#1327](https://github.com/automerge/automerge/issues/1327))
* `past-conflict-whole` · A clone of an old version leaves out the conflicts in nested maps and lists that a later edit resolved
* `patch-counter-rounded` · Patches give the change in a counter as a floating-point number, which rounds past 2^53 ([automerge/automerge#1869](https://github.com/automerge/automerge/issues/1869))
* `patch-list-last-counter` · Merging an increment of the last list item with an insert after it panics
* `patch-list-last-counter` · A merge that increments the last list item and adds another gives the new item the counter's index
* `patch-list-winner` · A diff gives a losing value of a list item when its writer had set the item twice ([automerge/automerge#1848](https://github.com/automerge/automerge/issues/1848))
* `patch-restored-text` · The diff also removes characters that it never added
* `patch-surviving-text` · A merge reports a conflict, but not the value that survives the deletion ([automerge/automerge#1745](https://github.com/automerge/automerge/issues/1745))
* `patch-surviving-text` · The document shows the deleted value, because it is updated from the patches ([automerge/automerge#1745](https://github.com/automerge/automerge/issues/1745))
* `patch-surviving-value` · A merge reports a conflict, but not the value that survives the deletion ([automerge/automerge#1745](https://github.com/automerge/automerge/issues/1745))
* `patch-surviving-value` · The document shows the deleted value, because it is updated from the patches ([automerge/automerge#1745](https://github.com/automerge/automerge/issues/1745))
* `queued-same-actor` · The saved file holds two changes that conflict, so it cannot be opened
* `reject-inverted-mark` · The file loads, because nothing checks the order of marks
* `shifted-history` · A.marks ignores that a document comes from A.view, and looks for the text where it is now
* `sync-unknown-need` · A request for an unknown change stops every reply
* `sync-waiting-change` · Automerge 0.7.2 asks for the missing dependency of every waiting change, and leaves out the summary of what it has until they arrive. Without the summary, the peer cannot tell what to send.
* `text-slash-key` · splice joins the path with slashes, so it edits the text at a, b ([automerge/automerge#1740](https://github.com/automerge/automerge/issues/1740))
* `update-spans-graphemes` · updateSpans deletes one scalar for each grapheme it removes, so text stays behind and later edits in the same call are misplaced ([automerge/automerge#1840](https://github.com/automerge/automerge/issues/1840))
* `update-spans-shorten-parents` · Core 0.12.0 removes the first parents rather than the last when updateSpans shortens the list; fixed in 0.13.0
* `utf8-patch-block-removed` · joinBlock reports a deletion of one byte, though the block marker takes three ([automerge/automerge#1842](https://github.com/automerge/automerge/issues/1842))
* `utf8-update-spans-block` · updateSpans counts a block marker as one byte, though it takes three, so edits after it land in the wrong place ([automerge/automerge#1842](https://github.com/automerge/automerge/issues/1842))
* `wide-merge` · Merging many writers' changes panics
<!-- results:end -->

## Official Swift package

These observations come from upstream automerge-swift 0.7.2, built from a clean SwiftPM directory with the committed lockfile and no custom Swift or Rust code.

The public API does not expose operation IDs for scalar conflicts, so cases that require `conflicts@1` are unsupported. Swift can still run `values` and `pastvalues`. Both use `conflict-values@1` to check visible winners and distinct candidate values on shared keys. `pastvalues` also checks earlier versions after edits and a reload. Neither profile can tell how many writers assigned the same value from the set alone. Disjoint schedules give each writer its own scalar key.

Direct Swift probes loaded both conflict fixtures as documents and as individual changes. They recovered distinct values 456 and 789 at the conflicting frontier. Concurrent equal writes returned a single set member despite two heads. Two further observations matter when interpreting the pass counts. Swift object equality changed across an actor table reorder even though the old handle still worked, and a raw pre-epoch Date round trip lost one millisecond. The [adapter notes](../adapters/swift/README.md) explain the conversions used for portable checks.

The [raw Swift 0.7.2 probe results](swift-probes/0.7.2.json) capture these observations before adapter conversions. Run `adapters/swift/.build/debug/automerge-eval-swift --probe` from the repository root to reproduce them.

## Release comparison

At revision `1826356`, we ran the same JS adapter against a temporary exact install of [3.5.0](https://github.com/automerge/automerge/tree/4d2a8f6bfecfb7f1e4fca126e6d2122ac526f903) and the committed 3.6.0 pin. Both produced 36 passes and 2 unsupported cases. The only report difference was [causal-chain](../scenarios/history/causal-chain.json). After A1 → B1 → A2, A2 depended directly on A1 and B1 in 3.5.0, only B1 in 3.6.0. Both yielded integer 3 and retained all three changes on import. The new head hash changed from `127b5c9e…` to `cd067bc6…`. This matches the upstream changelog and illustrates why freshly generated hash equality would be misleading.

To repeat the comparison, run a scenario with `--adapter javascript` and `--adapter javascript-3.5.0`.

## JavaScript

* Seed 42 of the first generator originally failed across languages. JS getConflicts returned scalar strings and text as primitive strings. The adapter now identifies makeText operations through decodeChange. The original seed and the mixed-string-conflict case pass.
* In 3.6.0, inserting an Int wrapper using list.insertAt produced a nested map with a value field in a local probe. The adapter uses plain numbers. The [list integer probes](upstream-candidates.md#2-compare-integer-types-by-container) distinguish positive integers from zero and negative values.
* In a list with ID 1@aa whose first text ID was 2@aa, getObjectId(list, 0) returned 1@aa. The [implementation](https://github.com/automerge/automerge/blob/bc2d09ef52672fc7b1453d249c2995e9345ea381/javascript/src/implementation.ts#L1318) branches on a truthy property. Until the public API handles this reliably, JS declines the direct list-text profile. These observations describe the tested versions only.
