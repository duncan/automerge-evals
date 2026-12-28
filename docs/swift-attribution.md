# Compare Swift failures with pinned Rust and JavaScript

After [capturing a strict Swift upgrade](swift-evidence.md), use the same clean checkout and builds. Choose a **new directory outside the bundle**, under `generated/` or outside the checkout:

```sh
node runner/swift-attribution.js capture generated/upgrade generated/attribution
node runner/swift-attribution.js verify generated/upgrade generated/attribution
```

Capture checks the live build inputs and adapter fingerprints against the parent before and after two fresh `./automerge-eval upgrade --json` runs. Both start from `swift`, first comparing with `rust`, then with `javascript`. Both keep the fork manifest, **both** fixed peers (even the candidate itself), and exactly the parent's `--id` filter, if any. No release policy applies.

- `rust.json` and `javascript.json` preserve the original stdout bytes. Inspect these for every comparison, including reference runs with no matching fork failure.
- `index.json` (`swift-attribution/v1`) records the parent index SHA-256, evals revision, selection, commands, file names, raw SHA-256 digests and process exits. `attribution.findings` contains the [failure attribution](../runner/failure-attribution.js) for failed and expected-failure fork outcomes. Each finding keeps the target row and the two reference outcomes, joined by case, suite and exact peer, with writer and reader separate.

A `signature-match` means the same assertion difference (step, operation, path, expected, actual, basis, source and seed), not a proven cause. A different first failing step can give `different-signature` even for the same issue. Rejections are not assertion matches. Check the actual reference outcome: `no-reference-failure` does not imply a pass. Cause remains `unresolved`; nothing waives a regression.

Copy both directories intact to verify offline from a trusted checkout with root dependencies installed. Verification checks the parent, including its **exact index bytes** against the companion digest, validates each strict report against the archived pins and selected catalog, and recomputes the findings. It never runs archived commands or uses recorded paths to locate files. As with the parent, this checks internal consistency, not authenticity.

Both commands exit **0** for valid evidence, even when a strict exit is **1** (blocked) or **2** (infrastructure error or nothing ran). Invalid evidence or command errors exit **2**. A directory without `index.json` is incomplete.
