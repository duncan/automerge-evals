# Local validation · 2026-12-21

macOS arm64, Node 26.14.0, npm 11.21.3, rustc 1.91.1. Locked npm installs in both directories and a locked debug Cargo build. Tested implementation revision `6724fdd`. CI is configured separately and was not run on GitHub.

| Check | Passed | Unsupported | Failed or infrastructure errors |
| --- | ---: | ---: | ---: |
| Runner tests, including wrong responses | 11 | 0 | 0 |
| Scenario validation | 41 | 0 | 0 |
| Rust behavioral | 37 | 0 | 0 |
| JavaScript behavioral | 35 | 2 | 0 |
| Four interop scenarios × four ordered pairs | 16 | 0 | 0 |
| Pinned Rust fixture verification | 4 | 0 | 0 |
| Fixture imports on both adapters | 7 | 1 | 0 |
| Seeds 42–141 × four ordered pairs | 400 | 0 | 0 |

No skips or expected failures. Each fixture import tests both full document and individual changes. JS lacks numeric64@1 for wide-numbers and list-text@1 for list-text-id. Only wide-numbers is also a fixture. The coverage guard accepted these results. Rust formatting and Clippy with warnings denied passed. Seed 42 and its saved replay compared equal. Use the README commands with `--count 100` for the larger generated run.

## Release comparison

Ran the same JS adapter against a temporary exact install of [3.5.0](https://github.com/automerge/automerge/tree/4d2a8f6bfecfb7f1e4fca126e6d2122ac526f903) and the committed 3.6.0 pin. Both produced 35 passes and 2 unsupported cases. The only report difference was [causal-chain](../scenarios/history/causal-chain.json). After A1 → B1 → A2, A2 depended directly on A1 and B1 in 3.5.0, only B1 in 3.6.0. Both yielded integer 3 and retained all three changes on import. The new head hash changed from `127b5c9e…` to `cd067bc6…`. This matches the upstream changelog and illustrates why freshly generated hash equality would be misleading.

To repeat without changing the pins, run these commands from the repository root.

```sh
mkdir -p generated/older
cp adapters/javascript/main.js generated/older/main.mjs
npm install --ignore-scripts --prefix generated/older --save-exact @automerge/automerge@3.5.0
echo '{"protocol":1,"adapters":{"javascript":{"command":["node","generated/older/main.mjs"],"version":"3.5.0"}}}' > generated/older.json
./automerge-eval run --manifest generated/older.json --json > generated/before.json
./automerge-eval run --adapter javascript --json > generated/after.json
./automerge-eval compare generated/before.json generated/after.json
```

The last command intentionally exits 1 when it finds differences.

## Binding observations

* Seed 42 originally failed across languages. JS getConflicts returned scalar strings and text as primitive strings. The adapter now identifies makeText operations through decodeChange. The original seed and the mixed-string-conflict case pass.
* In 3.6.0, inserting an Int wrapper using list.insertAt produced a nested map with a value field in a local probe. A plain safe integer produced a signed integer. The adapter uses the latter.
* In a list with ID 1@aa whose first text ID was 2@aa, getObjectId(list, 0) returned 1@aa. The [implementation](https://github.com/automerge/automerge/blob/bc2d09ef52672fc7b1453d249c2995e9345ea381/javascript/src/implementation.ts#L1318) branches on a truthy property. Until the public API handles this reliably, JS declines the direct list-text profile. These observations describe the tested versions only.
