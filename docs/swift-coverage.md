# Swift coverage evidence

Keep the raw runner reports beside a [strict upgrade bundle](swift-evidence.md). This is a separate measurement, **not a release verdict**. A filtered upgrade still has a full catalog; coverage uses the whole catalog without changing the upgrade selection or writing into its bundle.

## Capture on macOS

First [capture the upgrade bundle](swift-evidence.md). Keep the same clean checkouts, installed adapters and fork manifest. Use a new sibling directory under `generated/` or outside the checkout, with an existing parent:

```sh
node runner/swift-coverage.js capture generated/upgrade generated/coverage
```

Capture checks the source evidence, live inputs, evals revision and adapter digests before and after the commands. It doesn't rebuild. It runs `./automerge-eval` from the repo root with `--manifest generated/head/automerge-swift/Evals/.build/versions.json --json` and explicit participants. The usual generated failure files under `failures/` are local replay aids, not part of this archive. Save them separately before rerunning if needed.

| Scope | Participants | Selection |
| --- | --- | --- |
| `run` | `--adapter swift` and `--adapter swift-fork` separately | All non-interop scenarios |
| `fixtures run` | Same two single adapters | All fixture imports, separate from scenario execution |
| `interop` | Each ordered `--pair` below | All interop scenarios |
| `generate` | Each of the same pairs | `rich` v3 (strict and `--disjoint` separately), `values` v2 and `pastvalues` v1, each `--seed 42 --count 10` |

Use the four builds `swift`, `swift-fork`, `rust` and `javascript`. Include a pair exactly once if either participant is a Swift build: two Swift self-pairs, both Swift-to-Swift directions and eight directions involving Rust or JavaScript. That's 64 commands, including 48 generated runs. Seeds 42–51 are a bounded initial sample, not all profiles or a substitute for longer random runs. Capture checks the versioned source labels against the generators.

With Swift 0.7.2, all 70 strict `rich` rows involving released Swift are `unsupported`: it lacks `conflicts@1` operation identities. The fork gets strict coverage, but there is no before-and-after comparison for that contract. `values` and `pastvalues` exercise both Swift builds without asserting operation identities.

## Verify offline

Copy both directories. In a trusted evals checkout with root dependencies installed:

```sh
node runner/swift-coverage.js verify generated/upgrade generated/coverage
```

Both commands exit **0 for valid evidence**, including failures, and **2 for capture or verification errors**. A missing coverage `index.json` means capture didn't finish. Verification doesn't run commands from evidence, require adapter installations, regenerate schedules or use today's scenario list.

- `index.json` (`swift-coverage/v1`) binds the exact source `index.json` SHA-256 (`indexSha256`) and evals revision to an ordered `runs` list. Each entry records scope, participants, command arguments, process exit, filename and SHA-256 of unmodified stdout. Generated entries include profile, disjoint flag and versioned source. `verify(bundle, dir)` in `runner/swift-coverage.js` returns `{ index, reports }`, with `reports[i]` corresponding to `index.runs[i]`.
- Verification checks the expected commands, ordered participants and versions, case IDs and generated seeds per scope, counts and process exits. Runner exit 1 denotes at least one `failed` or `infrastructure-error` row. `expected-failure`, `unsupported` and `skipped` are distinct non-passes that don't by themselves cause exit 1. Inspect the original rows for reasons and reproduction details.
- The indexes are unsigned. Checks detect inconsistency, not coordinated rewriting or false claims of execution. Treat archived command strings as data, not trusted shell input. For reproduction use the recorded evals revision and matching builds.
