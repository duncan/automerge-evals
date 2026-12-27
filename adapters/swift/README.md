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

With the [Rust and JS adapters built](../../docs/running.md#all-implementations), run `npm run --silent report:swift` to print the coverage report. This reruns all three adapters with 100 seeds each for shared keys with operation IDs (`rich`), shared keys with distinct candidates (`values`), historical reads of those candidates (`pastvalues`) and disjoint keys (`rich --disjoint`). The `values` and `pastvalues` rows each count five ordered pairs per seed: Swift with itself and both directions with Rust and JavaScript. Neither replaces the unsupported operation-ID checks. To render an existing macOS CI artifact instead, run `node adapters/swift/report.js PATH_TO_EXTRACTED_ARTIFACT` at the matching project revision. CI uses ten seeds per schedule.

## What the public API permits

* The adapter uses Swift Document for creation, editing, explicit commits, merging, full serialization and applying changes. It requests scalar indexing on creation. This release's loader takes no text encoding argument. A direct probe observed Unicode scalar indexing after reload.
* Swift exposes history and per-change bytes, hashes and dependencies through [getHistory and change(hash:)](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/Document.swift). The adapter excludes the history of a fork at the requested frontier when exporting a suffix. This preserves individual change boundaries. Historical inspections read a temporary fork.
* The public API has marks but no spans or block markers, so the adapter omits `spans@1`. It has no unmark either. Its documentation says to mark with null instead, which the adapter does.
* Cursors move only to the next element, so the adapter omits `cursor-before@1`. A cursor cannot be rebuilt from its public description, so the adapter keeps each one in memory and omits `cursor-exchange@1`. There are no element IDs.
* The [public getAll API](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/Document.swift) returns a `Set<Value>`. The [binding conversion](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/rust/src/value.rs) drops scalar operation IDs, and `Set<Value>` uses Swift `String` canonical Unicode equivalence (collapsing NFC `é` and NFD `e\u0301` into one element). The adapter omits `conflicts@1`, advertises `conflict-values@1` for distinct candidate values, and tracks the Unicode canonical-equivalence collapse as an `xfail` on `conflict-values-unicode`. [Direct probes](Sources/Probes.swift) also independently inspect current and historical candidate values for the two excluded fixtures.
* [ObjId](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/ObjId.swift) is opaque. [Observation.swift](Sources/Observation.swift) decodes its public debug string using the pinned Rust ExId v0 layout, retaining actor and counter and discarding the local actor table index. This is version-specific and outside Swift's documented identity contract. Unknown layouts cause an error. Recheck on upgrades. The probe also reports the binding's own equality result before conversion.
* [ScalarValue.Timestamp](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/Sources/Automerge/ScalarValue.swift) uses floating-point Date and truncates to milliseconds on write. The adapter verifies the converted millisecond, adjusting the Date into that millisecond if needed. Reads round to the nearest millisecond. Very large timestamps can exceed Date precision. Unrepresentable writes fail. Passing wide-numbers covers the tested integer limits, signed zero and binary64. It does not establish exact Date support for every Int64 timestamp.
* ActorId accepts at most 128 bytes.

### Canonically equivalent map keys

In [unicode-map-keys](../../scenarios/interop/unicode-map-keys.json), Swift 0.7.2's `keys` and `keysAt` return both spellings in `[String]`. `get` and `getAt` read different objects for U+00E9 and U+0065 U+0301. Deleting the former after loading the file leaves the latter intact. This is different from the `Set<Value>` limitation above.

The previous adapter rejected this case at the first inspection with `Canonically equivalent map keys`. That was an adapter limitation, not an Automerge failure: assigning both spellings to a Swift `[String: Int]` leaves one entry, as does decoding a JSON object with both keys through `JSONSerialization` into `[String: Any]`. Edit requests carry keys as **values** in path arrays, so neither spelling is lost on input. [ExactMap](Sources/ExactMap.swift) indexes observed map entries and JSON pointers by UTF-8 bytes and emits each member separately, using Foundation for JSON string escaping. The historical comparison uses the same byte-preserving encoding. Reproduce with `./automerge-eval interop --id unicode-map-keys --pair swift,swift`.
