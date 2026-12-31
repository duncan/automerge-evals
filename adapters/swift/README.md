# Upstream Swift adapter

This macOS JSON Lines executable uses the official [automerge/automerge-swift 0.7.2 release](https://github.com/automerge/automerge-swift/releases/tag/0.7.2). Swift Package Manager resolves the exact version in [Package.swift](Package.swift) to the commit in [Package.resolved](Package.resolved) and checks the published XCFramework against the upstream checksum. The [release lockfile](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/rust/Cargo.lock) lists the Automerge Rust crate at 0.7.2. The adapter uses the unmodified package through the Swift Automerge product.

## Run locally

From the repository root on macOS with Node 22+, Git and Xcode with Swift 6, run the following. Leave `LOCAL_BUILD` unset so the upstream manifest selects its published binary.

```sh
npm ci --ignore-scripts
npm run build:swift
./automerge-eval run --adapter swift
./automerge-eval fixtures run --adapter swift
./automerge-eval interop --adapter swift
./automerge-eval generate --profile values --adapter swift --seed 42 --count 10
./automerge-eval generate --profile pastvalues --adapter swift --seed 42 --count 10
./automerge-eval generate --disjoint --adapter swift --seed 42 --count 10
adapters/swift/.build/debug/automerge-eval-swift --probe
```

With the [Rust and JS adapters built](../../docs/running.md#all-implementations), run `npm run --silent report:swift` to print the coverage report. This reruns all three adapters with 100 seeds each for shared keys with operation IDs (`rich`), shared keys with distinct candidates (`values`), historical reads of those candidates (`pastvalues`) and disjoint keys (`rich --disjoint`). The `values` and `pastvalues` rows each count five ordered pairs per seed: Swift with itself and both directions with Rust and JavaScript. Neither replaces the unsupported operation-ID checks. To render an existing macOS CI artifact instead, run `node adapters/swift/report.js PATH_TO_EXTRACTED_ARTIFACT` at the matching project revision. The Evaluate workflow uses 100 seeds each for `values` and `pastvalues` and ten each for shared and disjoint `rich`.

With the pinned Rust adapter built, `node adapters/swift/request-test.mjs` checks exact U+FEFF writes via a second reader. See [checkpoint results and the independent read limitation](../../docs/swift-checkpoints.md).

## What the public API permits

* The adapter uses Swift Document for creation, editing, explicit commits, merging, full serialization and applying changes. It requests scalar indexing on creation. This release's loader takes no text encoding argument. A direct probe observed Unicode scalar indexing after reload.
* Swift exposes history and per-change bytes, hashes and dependencies through [getHistory and change(hash:)](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/Document.swift). The adapter excludes the history of a fork at the requested frontier when exporting a suffix. This preserves individual change boundaries. Historical inspections read a temporary fork.
* The public API has marks but no spans or block markers, so the adapter omits `spans@1`. It has no unmark either. Its documentation says to mark with null instead, which the adapter does.
* Cursors move only to the next element, so the adapter omits `cursor-before@1`. A cursor cannot be rebuilt from its public description, so the adapter keeps each one in memory and omits `cursor-exchange@1`. There are no element IDs.
* The [public getAll API](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/Document.swift) returns a `Set<Value>`. The [binding conversion](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/rust/src/value.rs) drops scalar operation IDs, and `Set<Value>` uses Swift `String` canonical Unicode equivalence (collapsing NFC `é` and NFD `e\u0301` into one element). The adapter omits `conflicts@1`, advertises `conflict-values@1` for distinct candidate values, and tracks the Unicode canonical-equivalence collapse as an `xfail` on `conflict-values-unicode`. [Direct probes](Sources/Probes.swift) also independently inspect current and historical candidate values for the two excluded fixtures.
* [ObjId](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/ObjId.swift) is opaque. [Observation.swift](Sources/Observation.swift) decodes its public debug string using the pinned Rust ExId v0 layout, retaining actor and counter and discarding the local actor table index. This is version-specific and outside Swift's documented identity contract. Unknown layouts cause an error. Recheck on upgrades. The probe also reports the binding's own equality result before conversion.
* [ScalarValue.Timestamp](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/ScalarValue.swift) uses floating-point Date and truncates to milliseconds on write. The adapter verifies the converted millisecond, adjusting the Date into that millisecond if needed. Reads round to the nearest millisecond. Very large timestamps can exceed Date precision. Unrepresentable writes fail. Passing wide-numbers covers the tested integer limits, signed zero and binary64. It does not establish exact Date support for every Int64 timestamp.
* ActorId accepts at most 128 bytes.
* A commit takes a message and a date, and history reports both, so the adapter declares `metadata@1`. There is no public API for authors, read-only sync, start cursors, replacing a block, loading with missing changes or rescuing a file. A cursor's bytes can be read but not turned back into a cursor. The loader's missing text encoding argument also rules out `utf8@1`, `utf16@1` and `grapheme@1`.

### Canonically equivalent map keys

In [unicode-map-keys](../../scenarios/interop/unicode-map-keys.json), Swift 0.7.2's `keys` and `keysAt` return both spellings in `[String]`. `get` and `getAt` read different objects for U+00E9 and U+0065 U+0301. Deleting the former after loading the file leaves the latter intact. This is different from the `Set<Value>` limitation above.

The previous adapter rejected this case at the first inspection with `Canonically equivalent map keys`. That was an adapter limitation, not an Automerge failure: assigning both spellings to a Swift `[String: Int]` leaves one entry, as does decoding a JSON object with both keys through `JSONSerialization` into `[String: Any]`. Edit requests carry keys as **values** in path arrays, so neither spelling is lost on input. [ExactMap](Sources/ExactMap.swift) indexes observed map entries and JSON pointers by UTF-8 bytes and emits each member separately, using Foundation for JSON string escaping. The historical comparison uses the same byte-preserving encoding. Reproduce with `./automerge-eval interop --id unicode-map-keys --pair swift,swift`.

### Canonically equivalent mark names

[patch-unicode-mark-names](diagnostics/patch-unicode-mark-names.json) puts two marks on `x`: U+00E9 → integer 1 and U+0065 U+0301 → integer 2. It checks both directly, saves and reloads, checks the whole observation including history, then applies the diff from empty. Reproduce after building the adapters:

```sh
./automerge-eval replay adapters/swift/diagnostics/patch-unicode-mark-names.json --all
adapters/swift/.build/debug/automerge-eval-swift --probe
```

**Swift 0.7.2 fails at the diff.** Rust 0.13.0 and JavaScript 3.6.0 pass. In the [direct public API probe](Sources/Probes.swift), `marks(obj:)` after reload returns both names and values. `difference(from:to:)` emits a `SpliceText` for `x` with only one entry and no compensating `Marks` patch. Across runs the entry was either `[233] → Int(2)` or `[101, 769] → Int(1)` (decimal scalars). The surviving name carries the *other* name's value. This loss is visible before [adapter conversion](Sources/Patches.swift) or JSON serialization.

The binding's [Rust code](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/rust/src/patches.rs#L127-L139) copies the core mark set into a `HashMap<String, Value>` with distinct keys but no guaranteed traversal order. The [generated Swift decoder](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/AutomergeUniffi/automerge.swift#L3205-L3218) assigns `dict[key] = value`. Swift treats the spellings as equal, keeping the first key and replacing its value. The [public patch](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/Patch.swift#L62) contains that dictionary, not two entries the adapter can recover. This points to a binding limitation, not lost document data or evidence of a Rust core bug.

This is a replay diagnostic, **not included in scenario totals**. It has no `xfail`: the first difference varies between a missing key and a wrong integer, even the missing key varies if the values are made identical, and a single exact failure signature would be flaky. `report:swift` includes the direct observation. The [runner test](../../tests/patches.test.js) accepts both a complete splice and a splice followed by a mark, and rejects either lost name or swapped values.

#### Fork comparison

At [duncan/automerge-swift 4ec9e56](https://github.com/duncan/automerge-swift/tree/4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6), the same replay **rejects step 4**, before the diff. The [fork adapter](https://github.com/duncan/automerge-swift/blob/4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6/Evals/Sources/Observation.swift#L65-L70) reads spans even for a marks-only check. Directly after reload, `snapshot.marks(in:)` returned both, but `snapshot.spans(in:)` threw `equivalentKeys("é")`: the [public span API](https://github.com/duncan/automerge-swift/blob/4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6/Sources/Automerge/Span.swift#L26-L34) deliberately rejects a lossy dictionary.

Separately requesting the fork's diff from empty to the edit heads, without inspection, gave a splice with U+0065 U+0301 → 2 followed by a mark over `[0,1)` with U+00E9 → 1. Applying those wire patches with `comparePatched` reproduced the expected text and both marks. The [fork patch conversion](https://github.com/duncan/automerge-swift/blob/4ec9e56cbc95904aec2938dcf9a8e18e5c8942e6/Sources/Automerge/Patch.swift#L43-L54) explicitly handles this collision. This separate check is not a passing replay.
