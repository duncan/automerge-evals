# Add an implementation

Implement the [v1 protocol](protocol.md) in a standalone program in any language. Standard input and output are the only required transport. Use your own API, data structures and build system. The runner needs Node and `npm ci`. You can consume committed fixtures without either reference implementation installed.

1. Implement hello and reset. Advertise the actual implementation version and supported capabilities. Keep log messages off stdout.
2. Store named documents and start with create, edit, fork, merge and inspect. Use a single transaction per edit and a fresh test actor per handle. Preserve string versus text and number tags. Enumerate heads and the complete dependency graph even in the core profile.
3. Put your command vector in a local copy of [versions.json](../versions.json). For example, replace the adapters object or add an entry like the following alongside the pinned references.

```json
{
  "protocol": 1,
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

5. Add binary and change exchange, history and conflicts. Start binary bring-up with the [12-rung atomic binary ladder](binary-ladder.md) (`atomic-01-empty` through `atomic-12-compressed`). Keep pending remote changes across requests. Never convert imports into local writes. With both entries in your manifest, run `./automerge-eval interop --manifest generated/local.json --pair candidate,javascript` and reverse the pair. Then run generated schedules. Self-pairs help isolate round-trip failures.

Check the reference [Rust](../adapters/rust/src/main.rs) and [JavaScript](../adapters/javascript/main.js) programs for independent translations. JS uses public change decoding to distinguish conflicted string types. Native Rust uses deterministic test actor setters. The [Swift example](../adapters/swift/README.md) shows how a binding can handle missing identifiers. The optional manifest field `"platforms":["darwin"]` limits automatic selection to matching Node process.platform values. An explicit adapter or pair selection still attempts the named command. The optional `builds` object lists more releases of the implementations in `adapters`. Each entry adds a `family` naming its current adapter, and takes part only when named or with `--versions`.
