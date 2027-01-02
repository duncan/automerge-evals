# Save marked text and keep editing

```sh
./automerge-eval mark-saves --adapter rust --seed 42 --json
```

A file that renders correctly can still put the next letter on the wrong side of a formatting boundary. This checkpoint requires both a file witness and a fresh peer that continues from the file alone. It includes the histories from [mark-writes](mark-writes.md), but this time the writers have to resume from standalone saves.

## Admission

Offer `root-text-mark-read@1`, `root-text-mark-splices@1`, `root-text-mark-writes@1`, `root-text-mark-documents@1` and `root-text-mark-saves@1` together. Alternatively offer `core@1`, `text@1`, `marks@1`, `spans@1`, `changes@1`, `conflicts@1` and `binary@1`. The complete general set takes precedence. Reading a file or writing changes alone is insufficient. Use the same [marked history limits](mark-read.md#profile), [standalone file profile](mark-documents.md) and [one mutation per request](mark-writes.md#contract). No blocks, grouped edits (see [mark group documents](mark-group-documents.md)) or automatic formatting corrections.

## Six files per route

Use the [scalar text document schedule](text-documents.md) in both roles against both pinned peers. Start nine separate processes. Only the first gets the initial changes. Each subsequent `load` gets a real file and an actor, never a companion history.

1. Import and save the **base**. Load twice independently, edit both branches, retain the left deltas and save **right**.
2. Reopen right twice. In one process author a delayed change. In the other, deliver the left deltas and save **joined**.
3. Load joined, resume the left actor and save **next** after its edit. Load next, deliver the delayed change, resume the right actor and save **last** after its edit.
4. Load last, resume the left actor and save **fresh**. Return this file to a new process on the original side.

Check each save independently with the [marked document witness](../runner/mark-document-witness.js). Check ownership and operation identities, deleted scalars and their successor links, boundary names and flags, typed values and physical insertion order against the model. Preserve hidden rows even when the visible text is empty. Compare canonical changes and the complete graph, heads, actors, objects, conflicts, text, ranges and spans at each cut. Check the exact delta after every edit, including no-ops. Deliver actual bytes, not regenerated changes. The report retains files up to 4,096 bytes each; whole-file equality is not required. This checks persistence of the pinned encoding, not the separate editing-intent expectations.

## Cases

34 change-exchange histories plus 11 file cases give 180 routes. In `crossed-erased`, a writer saves a text after deleting every letter. The file must keep two crossing marks on the same name. When three delayed letters arrive, the first takes one value and the other two take the other. `dead-anchors` instead delivers a mark whose *two endpoints* follow deleted letters. `exact-names` keeps a leading U+FEFF and embedded zero bytes in names and values. In `name-edge` and `value-edge`, a single letter takes an encoded column from 255 to 256 bytes. A writer can use compression or leave it plain.
