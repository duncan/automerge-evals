# Inspecting a fixture write

[`changeWitness(input)`](../runner/format.js) reads **one** exported change without Automerge. Pass a lowercase hex string from `changes` or a Node `Buffer`. It throws on malformed or unsupported input. It does not change `inspectFile`'s [format-rule report](binary-format.md).

For example, the [null/boolean fixture](../fixtures/atomic-02-null-bool.json)'s first `payload.changes` entry gives:

```json
{
  "hash": "3862fdf3ba3ad0e746308fa3e5ad2d91ce458c47a229d1478cb6cbb00925585f",
  "actor": "aa", "deps": [], "seq": "1", "start": "1", "time": "0",
  "message": "", "suffix": "",
  "ops": [
    {"id":"1@aa", "key":"n", "value":{"null":null}, "pred":[]},
    {"id":"2@aa", "key":"f", "value":{"bool":false}, "pred":[]},
    {"id":"3@aa", "key":"t", "value":{"bool":true}, "pred":[]}
  ]
}
```

`actor` is the actor's exact bytes in hex. `deps` lists only immediate dependencies, sorted and unique. The sequence number, starting operation counter and signed time are decimal strings, not JavaScript numbers. IDs use the starting counter plus the row index, in encoded order. Keys and message preserve Unicode scalar sequences. A zero-length message gives `""`; `suffix` is every byte after the columns in hex, **not** an interpretation of author metadata.

The reader verifies the four-byte checksum against the full change hash computed from the type-1 framing and body, inflating a type-2 body first. It checks shortest integer encodings and compares the entire body to the evaluator writer's encoding. It does not compare compressed bytes. This profile accepts only non-inserting sets of null or booleans at distinct nonempty root keys, with no predecessors, additional actors or extra columns. Limits are 1 MiB each for input and inflated body, and 1–4096 operations. These are evaluator constraints, not general Automerge validity rules.

A witness shows what the bytes encode. The caller must compare the hash to the reported head, dependencies to the imported frontier, and the actor, counters, metadata (including any suffix) and operations to the expected write. The reader alone cannot establish that the change follows that history or that the writer owns an actor ID. It does not replay changes or check a full document.

## In fixture runs

On both the document and change import paths, the runner checks the last dependency-ordered change after the fixed post-import write. Its parents must be exactly the imported heads. The reserved actors are `eeee` for document import and `eeef` for change import, both at sequence 1. The first counter for this ordinary edit is one above the largest `maxOp` in the pinned document (1 on empty input). A larger gap can be legitimate on other input; this is a check of **the requested edit**, not a universal file-format rule.

Require time zero, no message or suffix, and exactly one root assignment of `true` to the fresh key `__post_import`, without predecessors. Compare the decoded hash with the reported tip and preserve the original actor map. The [external oracle](binary-ladder.md) still checks saved document bytes and ordered export independently. Without it, only the last exported change is independently decoded. A candidate that accepts its own broken bytes could still misencode the saved document or corrupt or reorder the preceding exported changes. Use `--oracle rust` to check those paths with another implementation.
