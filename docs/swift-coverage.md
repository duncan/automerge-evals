# Automerge Swift 0.7.2 coverage

SwiftPM resolved [automerge/automerge-swift](https://github.com/automerge/automerge-swift/tree/aa45d17ac92cef2b8ded63b47e65a28dc85e3418) at `aa45d17ac92cef2b8ded63b47e65a28dc85e3418`. The release Cargo.lock pins the Automerge Rust crate at 0.7.2.

Only runs involving Swift are counted. Interoperability covers 5 ordered pairs, counting the self-pair once. Each fixture case checks a document and individual changes.

| Suite | Passed | Unsupported | Failed | Infrastructure errors | Skipped or expected failures |
| --- | ---: | ---: | ---: | ---: | ---: |
| Behavior | 28 | 12 | 0 | 0 | 0 |
| Fixture imports | 2 | 2 | 0 | 0 | 0 |
| Interoperability | 40 | 5 | 0 | 0 | 0 |
| Shared scalar keys (100 seeds) | 0 | 500 | 0 | 0 | 0 |
| Disjoint scalar keys (100 seeds) | 500 | 0 | 0 | 0 | 0 |

## Hand-authored cases passing in every applicable run

- **Behavior** · concurrent-list, deleted-anchor, counter-list, list-middle, list-objects, map-lifecycle, nested-replacement, null-is-present, scalar-or-text, causal-chain, duplicate-delivery, fork-isolation, historical-delete, merge-idempotence, portable-values, reject-unknown-chunk, wide-numbers, delete-only-actor, escaped-keys, queued-tail, combining, concurrent-text, joiner, list-text-id, modifier, overlap, regional, utf-widths
- **Fixture imports** · portable-values, wide-numbers
- **Interoperability** · detached-child, document-return, incremental-exchange, list-put-delete-positive, offline-markdown, orphan-restart, shifted-history, timestamp-roundtrip

## Missing capabilities

Swift getAll returns a set of values. It cannot attach operation IDs to scalar candidates or distinguish equal assignments. Even an assertion that no hidden candidates remain requires this capability. The separate disjoint schedule keeps concurrent text, list and counter edits while giving each writer its own scalar key.

- `conflicts@1` · Shared scalar keys (generated), assignment-beats-delete, concurrent-map, conflict-changes, conflict-reload, counter-sum, equal-candidates, historical-conflict, independent-subkeys, list-resolve, mixed-string-conflict, noop-merge, parallel-objects, repeat-initial

## Direct public API observations

These observations bypass adapter conversions and are separate from the pass counts. The adapter recovers portable object IDs from the version-specific debug representation and checks millisecond conversion before writes.

- Equal assignments produced 2 heads. Swift getAll returned [7].
- conflict-reload (changes) returned [456,789] at the conflict and [456,789] at the latest heads.
- conflict-reload (document) returned [456,789] at the conflict and [456,789] at the latest heads.
- historical-conflict (changes) returned [456,789] at the conflict and [7] at the latest heads.
- historical-conflict (document) returned [456,789] at the conflict and [7] at the latest heads.
- After merging an earlier-sorting actor, ObjId(1001ff0001) became ObjId(1001ff0101). Swift equality returned `false`. The original handle read 💡.
- Raw Date input -905182979877 ms returned -905182979876 ms.
- Reloaded text used `unicodeScalar` indexing.
