# Author a mark or remove one

```sh
./automerge-eval mark-writes --adapter rust --seed 42 --json
```

Removing a mark that isn't there can leave the display unchanged **and still write a change**. A peer may be adding that mark concurrently. Even when both replicas show the same letters today, a later insertion can distinguish which side of a formatting boundary a writer chose.

## Contract

Offer `root-text-mark-read@1`, `root-text-mark-splices@1` and `root-text-mark-writes@1` together, or the [general splice profile](mark-splices.md#admission) with all six general capabilities. A reader or splice writer alone is unsupported. Keep the [marked history and display limits](mark-read.md#profile). Each `edit` has one mutation: a [plain scalar splice](mark-splices.md), `mark` or `unmark`. No creation of the text by the candidate, file I/O, grouped mutations (see [mark groups](mark-groups.md)), blocks or inference of desired formatting. Example mutations on an imported text containing `abc`:

```json
["mark", ["t"], 0, 2, "bold", {"bool":true}, "after"]
```

```json
["unmark", ["t"], 1, 2, "bold", "none"]
```

Use half-open Unicode scalar positions without normalization. `before` expands the start, `after` the end, `both` both edges and `none` neither. Names and string values are exact UTF-8. False and the empty string are values; null denotes removal.

## Pinned encoding

Predict [Rust 0.13.0](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/transaction/inner.rs) and [JavaScript 3.6.0](https://github.com/automerge/automerge/tree/bc2d09ef52672fc7b1453d249c2995e9345ea381), which share a core. An empty range with `none` writes nothing. Otherwise emit two consecutive action-7 insertions with no predecessors. The begin carries the name, tagged value and start flag. The unnamed end carries null and the end flag. Use the pre-edit [gap rule](mark-splices.md#pinned-behavior) at both endpoints, except that the end of an empty range names its own begin. Repeating an existing mark or removing an absent one does not excuse omitting a pair.

Use the [two-writer schedule](mark-splices.md#exchange) in both roles against both peers. Compare each live delta since the previous heads, full canonical changes, graph and both formatting views before passing on actual exports. A fresh process resumes the first actor. This measures encoding and display, not whether inheritance matches editing intent. The [concurrent start](../scenarios/rich-text/mark-concurrent-start.json) and [end](../scenarios/rich-text/mark-concurrent-end.json) expectations remain unchanged.
