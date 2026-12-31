# Swift and Rust checkpoint regression gate

The [Swift upgrade review](swift-readiness.md) reports four additional schedules separately. Each candidate exchanges data with the pinned Rust and JavaScript peers. Each run uses seed 42 and is independent of scenario selection. These are not 264 new scenarios, independent statistical samples, or a release verdict.

| Build in the fork manifest | [Exchange](exchange.md) | [Registers](registers.md) | [Register documents](register-documents.md) | [Repeat put](repeat-put.md) |
| --- | --- | --- | --- | --- |
| Swift 0.7.2 (`swift`) | 24/32 observed; see below | unsupported | unsupported | unsupported |
| Swift fork (`swift-fork`) | require 32/32 | require 72/72 | require 72/72 | require 88/88 |
| Rust 0.13.0 (`rust`) | require 32/32 | require 72/72 | require 72/72 | require 88/88 |
| Rust 0.12.0 (`rust-0.12.0`) | require 32/32 | require 72/72 | require 72/72 | require 88/88 |

**Read both the raw results and the regression gate.** A run of `exchange` that passes 24 routes and fails eight still exits 1. Only the pinned historical Swift release at `aa45d17ac92cef2b8ded63b47e65a28dc85e3418` has a lower regression floor. All its non-seeded exchange routes must pass. Each `seeded-42` route must pass or show the recorded `candidate:edit:inspect` rejection from the candidate session (`inspect: request rejected`), not a different mismatch, crash or timeout. That stage identifies the first observed failure, not a proof of its cause. This release exposes `conflict-values@1`, not `conflicts@1`; `registers`, `register-documents` and `repeat-put` may be unsupported with that conflict operation ID gap, never counted as passes. A newly supported run must pass. Check the baseline again when changing pins. No upgrade policy can change these results.

Repeat put runs 11 histories over two carriers (changes and documents), with each of two peers in both writer and reader roles. Verification checks the actual edit deltas, including empty exports for redundant puts, and reconstructs each saved document against its expected history. The continuation must include the effect of the delayed sibling. On failures the verifier checks which evidence should be present at that stage, including a retained mismatched delta or rejected document witness. A delta beyond the evidence budget is recorded as `null`, not as an empty export.

## Why test both sides of the adapter?

The seeded edit includes a key starting with U+FEFF. Foundation's `JSONSerialization` on macOS can drop this character from a decoded string. At evals `b8b285f55e92f0884efc4091124f2c2dadb940c6` with [fork ce5e14d](https://github.com/duncan/automerge-swift/tree/ce5e14d8a6907bbddfac470c8085af92fe4de80f), both Swift adapters first differed at the inspected key. Using `JSONDecoder` for requests preserves the input. The [adapter regression](../adapters/swift/request-test.mjs) reads the actual Swift-written change through Rust, including a BOM-only key, its value, an ordinary twin of another key, nested values and a commit message. This checks writes even if the historical Swift reader cannot inspect them.

There is a second boundary. Applying the expected change bytes directly to the released adapter bypasses its edit parsing. It exports those bytes unchanged, but inspection still rejects the leading-U+FEFF key. The pinned [generated binding](https://github.com/automerge/automerge-swift/blob/aa45d17ac92cef2b8ded63b47e65a28dc85e3418/AutomergeUniffi/automerge.swift) uses `String(bytes:encoding:)` when lifting UTF-8. That initializer can consume a leading byte-order mark. The fork uses Swift's native UTF-8 decoding. Do not repair an observation with the original input or normalize keys.

A direct macOS check without the evaluator or JSON reproduces the read limitation. With Swift 0.7.2, `keys` returned bytes starting with `122` (`z`), omitting `239, 187, 191` (U+FEFF), both before and after reload. `get` found the value only with the original, unmodified key. This explains why inspection, which enumerates keys before looking up each value, can reject the request even though the change itself survived.

```swift
import Automerge
let key = "\u{FEFF}z7a46"
let original = Document(textEncoding: .unicodeScalar)
try original.put(obj: .ROOT, key: key, value: .Boolean(true))
for doc in [original, try Document(original.save())] {
    print(Array(key.utf8), doc.keys(obj: .ROOT).map { Array($0.utf8) })
    print(try doc.get(obj: .ROOT, key: key) as Any, try doc.get(obj: .ROOT, key: "z7a46") as Any)
}
```

## Capture, verify and replay

Use the [same clean setup](swift-evidence.md#capture-on-macos) as the parent upgrade. The historical Rust build uses the same exact Cargo.lock and checked build command as the [offline ballot](swift-migration.md). The checkpoint capture rebuilds that adapter and records its own fingerprint. Run after capturing the parent, with a fresh destination:

```sh
review=generated/review
node runner/swift-checkpoints.js capture "$review/upgrade" "$review/checkpoints"
```

The `swift-checkpoints/v2` index binds the 16 reports, exact commands, adapter versions, historical lock and executable digest to the verified parent. The parent records the other builds, lockfiles and digests. Candidate and reference inputs must stay unchanged during capture. Replay an individual report in a prepared checkout, for example:

```sh
./automerge-eval repeat-put --adapter swift-fork \
  --manifest generated/head/automerge-swift/Evals/.build/versions.json --seed 42 --json
```

For a downloaded archive use the recorded evaluator checkout with root Node dependencies. Neither of these commands runs an adapter or executes stored commands:

```sh
node runner/swift-checkpoints.js verify "$review/upgrade" "$review/checkpoints"
node runner/swift-checkpoints.js gate "$review/upgrade" "$review/checkpoints"
```

`verify` exits 0 for consistent evidence, including a blocked gate. Historical `swift-checkpoints/v1` archives (12 commands, no repeat put) still verify and render with their original verdict. The current `gate` rejects v1 with exit 2: it cannot establish repeat-put coverage.

`capture` and `gate` exit 0 for no regression, 1 for a missed requirement, 2 for invalid evidence or infrastructure problems. The nightly job retains a nonzero capture status and still attempts to render. The offline review marks a missing companion (including in older archives) and excludes an invalid one. The checkpoint verifier regenerates the schedules, checks route order, counts, capabilities, exits, retained documents and deltas. It cannot recheck unrecorded replies or prove that particular code ran. Keep the raw artifacts for investigation.
