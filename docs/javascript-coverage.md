# Automerge JavaScript 3.6.0 coverage

[@automerge/automerge 3.6.0](https://github.com/automerge/automerge/tree/bc2d09ef52672fc7b1453d249c2995e9345ea381) · Upstream revision `bc2d09ef52672fc7b1453d249c2995e9345ea381`.

Only runs involving JavaScript are counted. Interoperability covers 5 ordered pairs, counting the self-pair once. Each fixture case checks a document and individual changes.

| Suite | Passed | Unsupported | Failed | Infrastructure errors | Skipped or expected failures |
| --- | ---: | ---: | ---: | ---: | ---: |
| Behavior | 38 | 2 | 0 | 0 | 0 |
| Fixture imports | 3 | 1 | 0 | 0 | 0 |
| Interoperability | 43 | 2 | 0 | 0 | 0 |
| Shared scalar keys (100 seeds) | 300 | 200 | 0 | 0 | 0 |
| Disjoint scalar keys (100 seeds) | 500 | 0 | 0 | 0 | 0 |

## Hand-authored cases passing in every applicable run

- **Behavior** · assignment-beats-delete, concurrent-list, concurrent-map, counter-sum, deleted-anchor, equal-candidates, independent-subkeys, mixed-string-conflict, parallel-objects, counter-list, list-middle, list-objects, map-lifecycle, nested-replacement, null-is-present, scalar-or-text, causal-chain, duplicate-delivery, fork-isolation, historical-conflict, historical-delete, merge-idempotence, conflict-reload, portable-values, reject-unknown-chunk, delete-only-actor, escaped-keys, list-resolve, noop-merge, queued-tail, repeat-initial, combining, concurrent-text, joiner, modifier, overlap, regional, utf-widths
- **Fixture imports** · historical-conflict, conflict-reload, portable-values
- **Interoperability** · detached-child, document-return, incremental-exchange, list-put-delete-positive, offline-markdown, orphan-restart, shifted-history, timestamp-roundtrip

## Missing capabilities

The JavaScript adapter cannot preserve all 64-bit numeric types or reliably identify a text object directly inside a list.

- `numeric64@1` · wide-numbers
- `list-text@1` · list-text-id

## Unsupported pairings

These cases were unsupported only in runs with the indicated partner. The table includes both directions.

- Swift · `conflicts@1` · Shared scalar keys (generated), conflict-changes
