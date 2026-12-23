# Add an implementation

Implement the [v2 protocol](protocol.md) in a standalone program in any language. Standard input and output are the only required transport. Use your own API, data structures and build system. The runner needs Node and `npm ci`. You can consume committed fixtures without either reference implementation installed.

1. Implement hello and reset. Advertise the actual implementation version and supported capabilities. Keep log messages off stdout.
2. Store named documents and start with create, edit, fork, merge and inspect. Use a single transaction per edit and a fresh test actor per handle. Preserve string versus text and number tags. Enumerate heads, the complete dependency graph and each change's actor even in the core profile.
3. Put your command vector in a local copy of [versions.json](../versions.json). For example, replace the adapters object or add an entry like the following alongside the pinned references.

```json
{
  "protocol": 2,
  "adapters": {
    "candidate": {
      "command": ["/absolute/path/to/adapter", "--stdio"],
      "version": "0.1.0"
    }
  }
}
```

4. Use only a trusted manifest. Commands run from the project root. With the example saved as `generated/local.json`, start here.

```sh
./automerge-eval run --manifest generated/local.json --adapter candidate --id map-lifecycle
./automerge-eval run --manifest generated/local.json --adapter candidate
./automerge-eval fixtures run --manifest generated/local.json --adapter candidate
```

5. Add binary and change exchange, history and conflicts. Start binary bring-up with the [14-rung atomic binary ladder](binary-ladder.md) (`atomic-01-empty` through `atomic-14-blocks`). Keep pending remote changes across requests. Never convert imports into local writes. With both entries in your manifest, run `./automerge-eval interop --manifest generated/local.json --pair candidate,javascript` and reverse the pair. Then run generated schedules. Self-pairs help isolate round-trip failures.
6. Add [sync](protocol.md#sync) once change exchange works. Run the scenarios in `scenarios/sync`, then `./automerge-eval generate --profile sync` with your pair.
7. Add [patches](protocol.md#patches) and [incremental saves](protocol.md#incremental-saves). Start with the scenarios in `scenarios/patches` and `scenarios/persistence`, then use the `patches` and `incremental` profiles.
8. Judge it. You also need the pinned Rust adapter, built with `npm run build`.

```sh
./automerge-eval judge --manifest generated/local.json --adapter candidate
```

This runs every layer and ends with one verdict. `run` alone isn't enough: an adapter that only understands its own files and messages can pass it, and one that advertises nothing has no failures. `judge` adds the fixtures, interop with Rust in both directions, new random schedules and the [binary format rules](binary-format.md). A candidate passes when:

* It supports every capability that the current Rust release does. To accept a gap, name it, as in `--without sync@1,patches@1`. The verdict repeats it.
* Something passes in every layer and nothing fails. If it gives the same wrong answer as Rust in a scenario that records a known failure, `judge` lists that scenario but doesn't count it.
* It follows every required format rule that Rust follows.

The random seeds are new each time and printed in the first line. Repeat them with `--seed`, and run more than 50 schedules per profile with `--count`. A pass means that these checks found nothing wrong. Keep the implementation's own tests too.

To compare a finished adapter with the pinned releases, add it to `builds` in the copied manifest with the `family` whose known failures it shares, then run `npm run --silent results -- --manifest PATH`. This prints the README's table with your build, its known failures and any new ones, and exits 1 if there are any. For example, [duncan/automerge-swift](https://github.com/duncan/automerge-swift), a fork of the Swift package, runs as `swift-fork`. Where it no longer has upstream's failure, the scenario sets that key to `null`.

Check the reference [Rust](../adapters/rust/src/main.rs) and [JavaScript](../adapters/javascript/main.js) programs for independent translations. JS uses public change decoding to distinguish conflicted string types. Native Rust uses deterministic test actor setters. The [Swift example](../adapters/swift/README.md) shows how a binding can handle missing identifiers. The optional manifest field `"platforms":["darwin"]` limits automatic selection to matching Node process.platform values. An explicit adapter or pair selection still attempts the named command. The optional `builds` object lists more releases of the implementations in `adapters`. Each entry adds a `family` naming its current adapter, and takes part only when named or with `--versions`.
