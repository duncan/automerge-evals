# Automerge Rust 0.13.0 coverage

[automerge 0.13.0](https://github.com/automerge/automerge/tree/5d528e77734afda035495be74805fbf32004ee8f) · Upstream revision `5d528e77734afda035495be74805fbf32004ee8f`.

Only runs involving Rust are counted. Interoperability covers 5 ordered pairs, counting the self-pair once. Each fixture case checks a document and individual changes.

| Suite | Passed | Unsupported | Failed | Infrastructure errors | Skipped or expected failures |
| --- | ---: | ---: | ---: | ---: | ---: |
| Behavior | 40 | 0 | 0 | 0 | 0 |
| Fixture imports | 4 | 0 | 0 | 0 | 0 |
| Interoperability | 43 | 2 | 0 | 0 | 0 |
| Shared scalar keys (100 seeds) | 300 | 200 | 0 | 0 | 0 |
| Disjoint scalar keys (100 seeds) | 500 | 0 | 0 | 0 | 0 |

## Hand-authored cases passing in every applicable run

- **Behavior** · assignment-beats-delete, concurrent-list, concurrent-map, counter-sum, deleted-anchor, equal-candidates, independent-subkeys, mixed-string-conflict, parallel-objects, counter-list, list-middle, list-objects, map-lifecycle, nested-replacement, null-is-present, scalar-or-text, causal-chain, duplicate-delivery, fork-isolation, historical-conflict, historical-delete, merge-idempotence, conflict-reload, portable-values, reject-unknown-chunk, wide-numbers, delete-only-actor, escaped-keys, list-resolve, noop-merge, queued-tail, repeat-initial, combining, concurrent-text, joiner, list-text-id, modifier, overlap, regional, utf-widths
- **Fixture imports** · historical-conflict, conflict-reload, portable-values, wide-numbers
- **Interoperability** · detached-child, document-return, incremental-exchange, list-put-delete-positive, offline-markdown, orphan-restart, shifted-history, timestamp-roundtrip

## Missing capabilities

No unsupported single-adapter or self-pair cases.

## Unsupported pairings

These cases were unsupported only in runs with the indicated partner. The table includes both directions.

- Swift · `conflicts@1` · Shared scalar keys (generated), conflict-changes
