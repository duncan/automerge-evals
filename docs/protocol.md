# Scenario and adapter protocol v2

The [JSON Schema](../schemas/scenario.json) uses draft 7. The root validates a scenario. Use the same file with fragments `#/definitions/request`, `#/definitions/reply`, `#/definitions/observation` and `#/definitions/mutation` for wire validation. Scenario format, wire protocol and individual capability revisions evolve separately.

## Transport

Read UTF-8 JSON, one object per line on stdin. Write and flush exactly one line on stdout per request. Diagnostics go to stderr. Calls are serial with a 15 second deadline each. Return `{"ok":null}` on mutation, `{"ok":RESULT}` for reads or `{"error":"diagnostic"}` for a rejected request. The runner checks shapes and operation-specific return types. Terminate on EOF.

A minimal opening exchange alternates requests and replies below.

```jsonl
{"op":"hello"}
{"ok":{"protocol":2,"version":"0.1.0","capabilities":["core@1"]}}
{"op":"reset"}
{"ok":null}
{"op":"create","doc":"a","actor":"aa"}
{"ok":null}
{"op":"inspect","doc":"a"}
{"ok":{"state":{},"objects":{},"conflicts":{},"heads":[],"graph":{},"actors":{}}}
```

Version is the implementation release string checked against the manifest. Reset discards every handle and pending change. All remaining requests have an `op` and a document name `doc`.

| Request | Additional wire fields | Result or effect |
| --- | --- | --- |
| create | actor | New empty root map |
| fork | from, actor | Independent writable copy at current heads of from |
| edit | do | Commit ordered mutations together, time 0, message absent |
| merge | from | Integrate source into doc locally |
| inspect | optional at, an array of hashes | Complete observation at that frontier or current heads |
| save | none | Full document as lowercase hex |
| load | actor, data | Open hex document as a fresh writable handle |
| changes | since, an array of hashes | Array of individual hex changes since heads, dependencies first. Empty heads mean all |
| apply | data | Apply the supplied array of hex changes in order, preserving identities |

A handle must have a unique actor for new writes. Actor IDs are nonempty lowercase hex byte strings. Hashes are 64 lowercase hex characters. An operation or non-root object ID is a positive decimal counter followed by `@` and the actor. Byte strings use lowercase hex throughout.

## Values and edits

A value is a single-key object. The root state is the contents of a map. Indices are ordinary JSON integers from 0 to 2147483647. Scalar numeric payloads are **strings**.

| Tag | Payload |
| --- | --- |
| null, bool | JSON null or boolean respectively |
| int, uint | Canonical signed or unsigned 64-bit decimal |
| f64 | 16 hex digits for IEEE 754 binary64 bits, most significant first |
| time | Signed 64-bit decimal milliseconds since Unix epoch |
| counter | Signed 64-bit decimal current value |
| bytes | Hex, including the empty string |
| str, text | Unicode scalar string, immutable or collaborative respectively |
| map, list | Object of tagged values or array of tagged values. Create empty and populate in order |

```json
[
  ["put", ["cards"], {"list":[]}],
  ["insert", ["cards",0], {"map":{}}],
  ["put", ["cards",0,"votes"], {"counter":"1"}],
  ["inc", ["cards",0,"votes"], "-1"],
  ["put", ["title"], {"text":"a💡b"}],
  ["splice", ["title"], 1, 1, "!"],
  ["del", ["cards",0]]
]
```

Paths are nonempty arrays of nonempty map keys and zero-based list indices. Traverse visible children. Put assigns a map entry or replaces an existing list element. Insert at a list gap. Del removes an entry. Inc adds a signed delta. Splice takes a text path, start, nonnegative deletion length and insertion. Count **Unicode scalars** in the current text at each mutation. No NFC conversion or grapheme snapping. For example 💡 occupies one scalar, four UTF-8 bytes and two UTF-16 code units. A combining mark, skin tone modifier, regional indicator or ZWJ each counts separately. Convert both boundaries for UTF-8 or UTF-16 APIs. Scenarios use in-bounds edits and exclude unpaired surrogates.

### Rich text

These mutations also take a text path. Positions are scalar indices, and a block marker takes up one position, where the text itself shows U+FFFC. Expand is `before`, `after`, `both` or `none`, and names the edges at which text typed later joins the mark.

| Mutation | Fields after the path | Effect |
| --- | --- | --- |
| mark | start, end, name, scalar value, expand | Apply a mark from start up to end |
| unmark | start, end, name, expand | Remove that mark from the range |
| splitBlock | index, block | Insert a block marker with these contents |
| joinBlock | index | Remove the block marker at index |
| updateSpans | spans, expand settings | Change the whole text to match the spans, editing only what differs |

A block is an object of tagged values. Unlike other edits, it can hold filled maps and lists. A span is `{"text":"…"}`, with optional `marks` from name to tagged scalar, or `{"block":{…}}`. Expand settings are `{"default":"after","marks":{"link":"none"}}`, where `marks` is optional.

```json
[
  ["mark", ["title"], 0, 4, "bold", {"bool":true}, "after"],
  ["splitBlock", ["title"], 4, {"type":{"str":"paragraph"},"parents":{"list":[{"str":"quote"}]}}],
  ["updateSpans", ["title"], [{"block":{"type":{"str":"heading"}}},{"text":"Plan","marks":{"bold":{"bool":true}}}], {"default":"none"}]
]
```

## Observation

* `state` contains all visible entries. A missing key differs from `{"null":null}`.
* `objects` maps RFC 6901 pointers to visible map, list and text IDs, excluding the root. Escape tilde as ~0 and slash as ~1.
* `conflicts` maps pointers with multiple candidates to objects keyed by operation ID. Include winner and losers. The value of each candidate is tagged, including recursively materialized containers.
* Optional `conflictValues` maps pointers with two or more distinct candidate values to a sorted array of unique tagged values. Adapters advertising `conflicts@1` may omit it (the runner derives it from `conflicts`). Bindings whose public API exposes candidate value sets without scalar operation IDs (such as `automerge-swift` 0.7.2) may advertise `conflict-values@1` and emit `conflictValues` while leaving `conflicts` empty.
* `heads` is the sorted list of tips. `graph` maps each reachable hash to its sorted immediate dependencies, including empty arrays. Pending changes with missing dependencies are outside the visible history.
* `actors` maps the same hashes to the actor that made each change. Hashes differ between independent runs of a scenario, so the runner names each change by its actor and its position among that actor's changes, then compares the causal order by those names.
* `marks` maps pointers of visible texts to `{"name","start","end","value"}` objects. `spans` maps them to the text's contents as spans, in order. Both leave out texts with nothing to report. Before comparing, the runner joins neighboring runs that are marked alike and drops marks whose value is null, so an adapter can report what its API returns.

## Capability gates

Both participants must declare all requirements of a case. `core@1` includes the lifecycle, map edits, null, booleans, safe signed integers, millisecond dates within the JS Date range, bytes, scalar strings and the complete observation shape. `list@1`, `counter@1`, `text@1` extend mutations and reads. `list-text@1` adds collaborative text directly in lists. `numeric64@1` adds wide integers, unsigned and binary64 values and wider timestamps. Keep counter arithmetic within the declared range. `marks@1` covers mark, unmark and the `marks` field. `spans@1` covers the other rich text mutations and the `spans` field. The runner ignores either field in cases that do not require it. `history@1` enables at, `conflicts@1` requires all conflict candidates keyed by operation ID, `conflict-values@1` requires distinct candidate values (without operation IDs or equal-value multiplicity), `binary@1` covers save/load, `changes@1` covers export/apply and `queue@1` adds out-of-order buffering. Without `conflicts@1`, only cases not requiring it can run, with an empty `conflicts` map.

## Scenario-only notation

`format: 1` plus id, category, description, source, basis, requires and steps are mandatory. Optional issue, seed, skip, xfail and fixture are described in [writing evaluations](writing-evals.md). Named documents persist across steps. Fork inherits the source role. Create and load default to the writer, with optional `"side":"reader"` in interop scenarios. Local merge cannot cross roles.

* `check` becomes inspect. Bind the observation with `as`. Optional `at` names a prior checkpoint whose heads to read. `same` names a checkpoint for full equality. `expect` selects exact fields and can include headCount and changeCount.
* `save` and `changes` bind results with `as`. Optional `since` names a checkpoint, defaulting to empty heads. Optional `count` asserts batch length.
* Load and apply take a binding name as `data`. Load may alternatively supply `file` (relative to `fixtures/upstream/`) and `sha256` to import a static upstream binary without regenerating it. Optional apply `indices` selects zero-based entries in the given order, permitting repeats. `rejectLoad` supplies literal `hex` (or `file` and `sha256`) and a fresh name and actor. It requires a load error. A crash or malformed response fails the run.
* Names are resolved by the runner before sending requests. No adapter needs a scenario parser.
