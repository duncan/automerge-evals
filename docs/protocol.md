# Scenario and adapter protocol v2

The [JSON Schema](../schemas/scenario.json) uses draft 7. The root validates a scenario. Use the same file with fragments `#/definitions/request`, `#/definitions/reply`, `#/definitions/observation` and `#/definitions/mutation` for wire validation. Scenario format, wire protocol and individual capability revisions evolve separately.

## Transport

Read UTF-8 JSON, one object per line on stdin. Lines end only at `\n`. Strings can contain U+2028 and U+2029, where some line readers, such as Node's `readline`, also break. Write and flush exactly one line on stdout per request. Diagnostics go to stderr. Calls are serial with a 15 second deadline each. Return `{"ok":null}` on mutation, `{"ok":RESULT}` for reads or `{"error":"diagnostic"}` for a rejected request. The runner checks shapes and operation-specific return types. Terminate on EOF.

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
| create | actor, optional author, optional unit | New empty root map |
| fork | from, actor, optional author | Independent writable copy at current heads of from, with its author and unit unless given another author |
| edit | do, optional message, optional time, optional at, an array of hashes, optional patches | Commit ordered mutations together. Without `time`, use 0, and without `message`, leave it absent. With `at`, [edit that version](#edits-at-a-past-version) |
| merge | from, optional patches | Integrate source into doc locally |
| inspect | optional at, an array of hashes | Complete observation at that frontier or current heads. If there are several ways to read a past version, try them all and report an error if they disagree |
| cursor | path, index, optional move, optional bytes, optional at | A cursor on that element, as a nonempty string |
| position | path, cursor, bytes or element, optional at | Current index of that cursor or element ID |
| elements | path, optional at | Array of the operation IDs of all elements, in order |
| save | none | Full document as lowercase hex |
| load | actor, data, optional author, unit and allowMissing | Open hex document as a fresh writable handle |
| rescue | actor, data | [What can be read](#damaged-files-and-missing-changes) of a file that does not open, as a new document |
| changes | since, an array of hashes | Array of individual hex changes since heads, dependencies first. Empty heads mean all |
| saveIncremental | optional since, an array of hashes | What is new since the last full or incremental save, or since those heads, as hex, or null when nothing is |
| loadIncremental | data, optional patches | Add hex data, one or more saved pieces joined, to an open document |
| apply | data, optional patches | Apply the supplied array of hex changes in order, preserving identities |
| diff | before, after, both arrays of hashes | [Patches](#patches) that turn the document at one frontier into the other |
| connect | peer, optional state, in hex, optional readOnly | Start a connection to that peer, with an empty sync state or a saved one |
| setReadOnly | peer, value | Start or stop ignoring that peer's changes during a connection |
| send | peer | The next sync message for that peer as hex, or null when there is nothing to say |
| receive | peer, data, optional patches | Take in a hex message from that peer |
| saveSync | peer | The sync state for that peer as hex, encoded to be kept for a later connection |

A handle must have a unique actor for new writes. Actor IDs are nonempty lowercase hex byte strings. Hashes are 64 lowercase hex characters. An operation or non-root object ID is a positive decimal counter followed by `@` and the actor. Byte strings use lowercase hex throughout.

## Stateless reads

The [read-only checkpoint](read-checkpoint.md) runs separately from scenario and fixture evaluation. Its wire definitions are separate fragments of the same schema: `#/definitions/readRequest`, `#/definitions/readReply` and `#/definitions/readTrace`. They do not extend `request`, `reply` or scenario steps. No existing adapter needs to accept them.

Opt in through v2 `hello`: `read-root-bool@1` covers both routes with `trace:false`. Advertise `trace-root-bool@1` **in addition** to support `trace:true`. Neither requires `core@1` or implies any writes. Both requests require exactly `op`, `data` and a boolean `trace`, with **no `doc`**. `readDocument` takes one saved document chunk as nonempty lowercase hex. `readBatch` takes an array of individual nonempty lowercase hex change chunks in dependency order, possibly empty. Read each input independently, in the order supplied.

```jsonl
{"op":"readBatch","data":[],"trace":true}
{"ok":{"observation":{"state":{},"objects":{},"conflicts":{},"heads":[],"graph":{},"actors":{}},"trace":{}}}
{"op":"readDocument","data":"00","trace":false}
{"error":"incomplete chunk","kind":"invalid"}
```

On success, `ok.observation` is the full raw [observation](#observation), without filtering or renaming. Include `ok.trace` exactly when requested, even for empty history. On rejection, return only a nonempty diagnostic `error` and `kind`, either `invalid` for malformed input or `unsupported` for valid input outside the profile. Only the kind matters for scoring; rejection is never a successful read.

The trace maps each full change hash to a record with all of these fields:

* `actor`, `seq`, `deps`: actor ID, sequence number and sorted unique immediate dependency hashes.
* `start`, `maxOp`, `time`: first and last operation counters and raw signed seconds. All integers, including `seq`, are canonical decimal strings. Counters and sequence numbers are positive.
* `message`, `suffix`, `bytes`: lowercase hex for the raw message, suffix and complete reproduced uncompressed change chunk. Use `""` for empty metadata, never for the chunk.
* `ops`: nonempty assignments in operation order, e.g. `[{"id":"1@aa","object":"_root","key":"n","value":{"null":null},"pred":[]}]`. Use operation IDs, exact nonempty keys, tagged null or boolean values and empty predecessor arrays.

[`validateReadExchange`](../runner/read-wire.js) checks wire shapes and trace presence only. It does not negotiate capabilities, check profile limits, validate the history or compare bytes with independent expectations.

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

Paths are nonempty arrays of nonempty map keys and zero-based list indices. Map keys identify exact Unicode scalar sequences. Preserve both `\u00e9` and `e\u0301` as distinct keys in the same map, including in observation objects and JSON pointers. Traverse visible children. Put assigns a map entry or replaces an existing list element. Insert at a list gap. Del removes an entry. Inc adds a signed delta. Splice takes a text path, start, nonnegative deletion length and insertion. Count **Unicode scalars** in the current text at each mutation. No NFC conversion or grapheme snapping. For example 💡 occupies one scalar, four UTF-8 bytes and two UTF-16 code units. A combining mark, skin tone modifier, regional indicator or ZWJ each counts separately. Convert both boundaries for UTF-8 or UTF-16 APIs. Scenarios use in-bounds edits and exclude unpaired surrogates.

### Messages, dates and authors

`metadata@1` covers a change's `message`, any string, and its `time`, a signed 64-bit decimal number of **seconds** since the Unix epoch, where 0 means undated. `authors@1` covers `author`, which is hex bytes that name who writes through a handle. Automerge stores an author only in the first change by each actor, and it applies to all of that actor's changes. A fork keeps writing as the author of its source, and an open file has no author unless `load` gives one.

### Position units

A document counts text positions in Unicode scalars unless `create` or `load` gives it a `unit`: `utf8` and `utf16` count code units and `grapheme` counts extended grapheme clusters, each with a capability of the same name, such as `utf8@1`. The unit then applies to every position that enters or leaves that document: splices, marks, blocks, cursors, observed marks and patches. A block marker is one U+FFFC, so it takes three positions in UTF-8. Forks keep the unit. Files do not store it. Scenarios place positions only at the boundaries of whole characters, because implementations may treat others differently.

### Edits at a past version

With `at`, the paths and positions of an edit refer to the document as it was at those heads, and its mutations see nothing later. The change depends on exactly those heads. The document then holds the new change along with everything it held before, as if a fork at those heads had been edited and merged back. The change can have an actor of its own, because the document's actor may already have made later changes. A rejected edit changes nothing, and the next edit without `at` sees the whole document.

### Rich text

These mutations also take a text path. Like map keys, mark names identify exact Unicode scalar sequences, including in spans and patches. Positions are scalar indices, and a block marker takes up one position, where the text itself shows U+FFFC. Expand is `before`, `after`, `both` or `none`, and names the edges at which text typed later joins the mark.

| Mutation | Fields after the path | Effect |
| --- | --- | --- |
| mark | start, end, name, scalar value, expand | Apply a mark from start up to end |
| unmark | start, end, name, expand | Remove that mark from the range |
| splitBlock | index, block | Insert a block marker with these contents |
| joinBlock | index | Remove the block marker at index |
| replaceBlock | index, block | Put a new marker with these contents in place of the one at index. Has its own capability, `replace-block@1` |
| updateSpans | spans, expand settings | Change the whole text to match the spans, editing only what differs |

A block is an object of tagged values. Unlike other edits, it can hold filled maps and lists. A span is `{"text":"…"}`, with optional `marks` from name to tagged scalar, or `{"block":{…}}`. Expand settings are `{"default":"after","marks":{"link":"none"}}`, where `marks` is optional.

```json
[
  ["mark", ["title"], 0, 4, "bold", {"bool":true}, "after"],
  ["splitBlock", ["title"], 4, {"type":{"str":"paragraph"},"parents":{"list":[{"str":"quote"}]}}],
  ["updateSpans", ["title"], [{"block":{"type":{"str":"heading"}}},{"text":"Plan","marks":{"bold":{"bool":true}}}], {"default":"none"}]
]
```

## Cursors and element IDs

These reads take the path of a visible list or text. With `at`, they follow the path and count positions as they were at those heads. Indices count list items or Unicode scalars, and a block marker takes one position.

`cursor` attaches to the element at an index below the current length, or to `"end"`, which always resolves to the length. While its element exists, the cursor resolves to that element's index. Afterwards `move` decides. With `"after"`, the default, it goes to the next surviving element, or else to the length. With `"before"` it goes to the previous surviving element, or else to 0. The string can be anything the adapter recognizes until the next reset. Adapters with `cursor-exchange@1` use Automerge's own string form, such as `3@aa`, `-3@aa` for `"before"` and `e` for the end, and accept strings from other adapters.

`start-cursors@1` adds the index `"start"`, for a cursor that always resolves to 0. With `cursor-bytes@1`, `"bytes":true` asks for Automerge's own binary form as hex, and `position` takes it back as `bytes`. The [layout](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/cursor.rs) is a version byte, 01, then 01 for the start or 02 for the end. For an element it is 03, the actor's length and bytes, the counter as unsigned LEB128, and 01 for `"before"` or 02 for `"after"`. Version 00 holds only the actor and the counter, and means `"after"`.

`elements` names each element by the operation that made its value, in the same form as an object ID. Giving a list item a new value gives it a new ID. `position` returns null for an element that is not there, because it was deleted, replaced or not yet made.

```jsonl
{"op":"cursor","doc":"a","path":["title"],"index":4,"move":"before"}
{"ok":"-6@aa"}
{"op":"position","doc":"a","path":["title"],"cursor":"-6@aa"}
{"ok":4}
{"op":"position","doc":"a","path":["title"],"element":"6@aa"}
{"ok":4}
```

## Sync

`sync@1` covers Automerge's sync protocol. A document keeps one sync state for each peer that it connects to. `peer` is only a name for that state, since the other document may belong to another adapter. Connecting again replaces the state. A saved state is opaque, and only the implementation that made it has to read it, so the runner never gives it to the other side. The protocol reaches the same result from a fresh state, with more traffic. So most sync scenarios show only that using a saved state does no harm. `sync-saved-state-used` shows that an adapter uses it, because its next message is smaller than one from a fresh state.

The protocol [assumes](https://github.com/automerge/automerge/blob/bc2d09ef52672fc7b1453d249c2995e9345ea381/rust/automerge/src/sync.rs#L1) that messages arrive once and in order. So the runner rejects a scenario that repeats, skips or reorders messages within a connection. A message is lost when the connection ends before it arrives, and then both sides must connect again.

```jsonl
{"op":"connect","doc":"a","peer":"b"}
{"ok":null}
{"op":"send","doc":"a","peer":"b"}
{"ok":"42000001000000020284"}
{"op":"send","doc":"a","peer":"b"}
{"ok":null}
```

`read-only-sync@1` adds `"readOnly":true` to `connect`. That side sends its own changes and ignores the ones that it receives, and both sides must still settle. The setting belongs to the connection, so a saved state does not include it. `read-only-switch@1` adds `setReadOnly`, which changes it while connected. A side that stops being read-only must then receive what it ignored.

## Patches

`patches@1` covers the patches that an implementation reports, so that an app can update what it shows. Ask for them with `diff`, or add `"patches":true` to `merge`, `apply`, `receive` or `loadIncremental`, whose reply is then the patches instead of null. Adapters with `edit-patches@1` also take it on `edit`. Implementations may choose different patches, so the runner does not compare them. It [applies them](../runner/patches.js) to what it observed before, and the result must be what it observes after.

When the heads before and after are identical, the patch list must be empty. This also applies to `diff` between identical heads. The runner applies the patches and checks the resulting state and spans first, so a patch count mismatch cannot hide an incorrect result.

The reply is `{"unit":UNIT,"patches":[…]}`. The unit says what text positions and lengths count, `scalar`, `utf8` or `utf16`, because converting them would need the text as it is before each patch. In UTF-8, a patch that takes only some of the bytes of a character or block marker is wrong. Scenarios cannot ask for patches from a document that counts graphemes, because typing can join two of them. Each patch applies to the result of the ones before it.

| Patch | Fields after the path | Effect |
| --- | --- | --- |
| put | value | Set a map entry or replace a list item |
| insert | values | Insert list items, or block markers in a text, from the index that ends the path |
| del | count, for lists and texts only | Delete a map entry, or that many items from the index that ends the path |
| inc | delta | Add to a counter |
| splice | index, text, marks | Insert text that has these marks, an object from name to value |
| mark | array of `{"name","start","end","value"}` | Mark ranges of a text. A null value removes the mark |

A new object arrives empty, and later patches fill it. A path that goes through a text leads into the block marker at that position. Leave out patches that only say whether a value has conflicts.

```jsonl
{"op":"diff","doc":"a","before":[],"after":["…"]}
{"ok":{"unit":"utf16","patches":[["put",["title"],{"text":""}],["splice",["title"],0,"Plan",{}]]}}
```

## Incremental saves

`incremental@1` covers files that grow by appending. A full save followed by the pieces saved after it, joined in order, is itself a valid file for `load`. `loadIncremental` adds pieces to an open document. Loading a file whose end is missing must fail with `load`, while `loadIncremental` keeps the pieces before the damage. A piece whose dependencies are missing waits for them.

## Damaged files and missing changes

`missing-changes@1` adds `"allowMissing":true` to `load`, which then opens a file even if changes that others depend on are missing. The changes that depend on them wait, as they do after `loadIncremental`. Without it, a file whose first chunk depends on missing changes must not open. `rescue@1` covers recovering what a file showed when its history does not open. The result is a new document with only the visible contents and a new history, so check its `state`, not its changes. An error means that nothing could be read.

## Observation

* `state` contains all visible entries. A missing key differs from `{"null":null}`.
* `objects` maps RFC 6901 pointers to visible map, list and text IDs, excluding the root. Escape tilde as ~0 and slash as ~1.
* `conflicts` maps pointers with multiple candidates to objects keyed by operation ID. Include winner and losers. The value of each candidate is tagged, including recursively materialized containers.
* Optional `conflictValues` maps pointers with two or more distinct candidate values to a sorted array of unique tagged values. Adapters advertising `conflicts@1` may omit it (the runner derives it from `conflicts`). Bindings whose public API exposes candidate value sets without scalar operation IDs (such as `automerge-swift` 0.7.2) may advertise `conflict-values@1` and emit `conflictValues` while leaving `conflicts` empty.
* `heads` is the sorted list of tips. `graph` maps each reachable hash to its sorted immediate dependencies, including empty arrays. Pending changes with missing dependencies are outside the visible history.
* `actors` maps the same hashes to the actor that made each change. Hashes differ between independent runs of a scenario, so the runner names each change by its actor and its position among that actor's changes, then compares the causal order by those names.
* `metadata` maps the same hashes to `{"time","message","author"}`, without a message or author that the change does not have. Give each change the author of its actor. The runner compares it by the same names as `actors`, and only in cases that require `metadata@1` or `authors@1`.
* `marks` maps pointers of visible texts to `{"name","start","end","value"}` objects. `spans` maps them to the text's contents as spans, in order. Both leave out texts with nothing to report. Before comparing, the runner joins neighboring runs that are marked alike and drops marks whose value is null, so an adapter can report what its API returns.

## Capability gates

All participants must declare all requirements of a case. The runner derives them from its steps and adds any that the scenario lists in `requires`. `core@1` includes the lifecycle, map edits, null, booleans, safe signed integers, millisecond dates within the JS Date range, bytes, scalar strings and the complete observation shape. `list@1`, `counter@1`, `text@1` extend mutations and reads. `list-text@1` adds collaborative text directly in lists. `text-elements@1` adds put and insert inside a text, where a string of any length is one element. It takes as many positions as it has scalars, and any other value takes one and shows as U+FFFC. `numeric64@1` adds wide integers, unsigned and binary64 values and wider timestamps. Keep counter arithmetic within the declared range. `marks@1` covers mark, unmark and the `marks` field. `spans@1` covers the other rich text mutations and the `spans` field. The runner ignores either field in cases that do not require it. `cursors@1` covers cursors that move after, on text. `cursor-before@1` adds `"move":"before"`, `list-cursors@1` adds cursors on lists and `cursor-exchange@1` adds passing cursors between implementations. `elements@1` covers element IDs. `sync@1` covers sync messages and states. `history@1` enables at on reads, `edit-at@1` enables it on edits, `edit-patches@1` covers the patches of an edit, `conflicts@1` requires all conflict candidates keyed by operation ID, `conflict-values@1` requires distinct candidate values (without operation IDs or equal-value multiplicity), `binary@1` covers save/load, `changes@1` covers export/apply and `queue@1` adds out-of-order buffering. Without `conflicts@1`, only cases not requiring it can run, with an empty `conflicts` map.

`patches@1` and `incremental@1` cover the two sections above. `changes@1` is separate: it covers exporting and applying individual changes.

The separate [bounded exchange](exchange.md) can opt into a subset of these same requests with `exchange-root-bool@1` instead of the full core, binary and change capabilities. It does not authorize regular scenarios or imply the stateless reader capabilities.

[Concurrent registers](registers.md) uses `register-root-bool@1` for a separate scheduled subset of `create`, `apply`, `edit`, `inspect` and `changes` with exact conflict IDs. This does not imply core, general conflict support or document exchange.

[Register documents](register-documents.md) additionally requires `register-document-root-bool@1` for `load` and `save` of the scheduled concurrent histories, or the full capability set documented there. [Repeat puts](repeat-put.md) add `register-repeat-put@1` to the two narrow register capabilities, or accept the full core set used for register documents. They check exact deltas, including the empty delta when a nonempty request has no effect. [Generated register histories](register-histories.md) require `register-histories@1` or the same full core set, and exercise overlapping imports, resumed actors and convergence. [Nested maps](nested-maps.md) use a separate `nested-maps@1` profile or `core@1`, `changes@1` and `conflicts@1` for one level of map objects through changes. [Map documents](map-documents.md) additionally require `nested-map-documents@1` for the narrow profile or `binary@1` for the full profile. [List changes](list-changes.md) require `root-list-null-bool@1` or `core@1`, `list@1`, `changes@1` and `conflicts@1` together. [List documents](list-documents.md) additionally require `root-list-documents@1` for the narrow profile or `binary@1` for the full profile. [Counter changes](counter-changes.md) require `root-counters@1` or `core@1`, `counter@1`, `changes@1` and `conflicts@1` together. [Counter documents](counter-documents.md) add `root-counter-documents@1` for the narrow profile or `binary@1` for the full profile. [List counter changes](list-counter-changes.md) require `list-counters@1` or `core@1`, `list@1`, `counter@1`, `changes@1` and `conflicts@1` together. [List counter documents](list-counter-documents.md) require `list-counters@1` and `list-counter-documents@1` or the full set `core@1`, `binary@1`, `list@1`, `counter@1`, `changes@1` and `conflicts@1`. [Compressed documents](compressed-documents.md) require the same full set or all three of `list-counters@1`, `list-counter-documents@1` and `compressed-list-counter-documents@1`. [Text documents](text-documents.md) require `root-text-splices@1` and `root-text-documents@1`, or `core@1`, `text@1`, `binary@1`, `changes@1` and `conflicts@1` together. [Text splices](text-splices.md) use `root-text-splices@1` or `core@1`, `text@1`, `changes@1` and `conflicts@1` together. [Text groups](text-groups.md) add `root-text-groups@1` to that narrow capability for several splices in one `edit`, or accept the same full set. [Text group documents](text-group-documents.md) require `root-text-group-documents@1` with the three narrow text capabilities `root-text-splices@1`, `root-text-groups@1` and `root-text-documents@1`, or the full set for text documents. [Compressed changes](compressed-changes.md) require `list-counters@1` and `compressed-list-counter-changes@1`, or `core@1`, `list@1`, `counter@1`, `changes@1` and `conflicts@1`.

The [marked text reader](mark-read.md) checks fixed changes, ranges and spans without asking the reader to write an edit. `root-text-mark-read@1` is a separate read-only capability. [Marked documents](mark-documents.md) adds `root-text-mark-documents@1` for standalone loads and continued delivery. [Typing in existing marks](mark-splices.md) adds `root-text-mark-splices@1` for ordinary scalar splices, not formatting edits. [Explicit mark and unmark requests](mark-writes.md) add `root-text-mark-writes@1` to those read and splice capabilities. [Groups of marks and splices](mark-groups.md) add `root-text-mark-groups@1` to those three for several such edits in one `edit`. [Marked saves](mark-saves.md) combine the read, splice and write capabilities with standalone loads and `root-text-mark-saves@1`. [Mark group documents](mark-group-documents.md) require `root-text-mark-group-documents@1` with the five narrow capabilities `root-text-mark-read@1`, `root-text-mark-splices@1`, `root-text-mark-writes@1`, `root-text-mark-groups@1` and `root-text-mark-documents@1`, or the same full set as marked saves.

## Scenario-only notation

`format: 1` plus id, category, description, source, basis and steps are mandatory. Optional requires, issue, seed, skip, xfail and fixture are described in [writing evaluations](writing-evals.md). Named documents persist across steps. Fork inherits the source role. Create and load default to the writer, with optional `"side":"reader"` in interop scenarios. Local merge cannot cross roles.

The separate [migration run](running.md#three-build-migration) accepts only `category: "migration"` and assigns three builds in order: writer (default), `"side":"relay"` and `"side":"reader"`. The same role and fork rules apply throughout the trip back. All three roles are required. No fixtures, skips or known failures are accepted here. The relay role is not available in pair scenarios. Roles are runner-only; wire requests are unchanged.

* `check` becomes inspect. Bind the observation with `as`. Optional `at` names a prior checkpoint whose heads to read. `same` names a checkpoint for full equality. `expect` selects exact fields and can include headCount and changeCount.
* `edit` can name a prior checkpoint as `at`, to edit the document as it was there.
* `cursor` binds a cursor with `as`. `position` takes that name as `cursor`, or `["NAME",index]` as `element` to look up an entry of an earlier `elements` step. It asserts `expect`, which is null for a missing element. `elements` binds its array and can assert `expect` or `same`. As in `check`, `at` names a checkpoint, and `basis` and `source` can override the scenario's.
* `cursor` with `bytes` can assert the exact form as `expect`. `position` also takes a literal cursor as `hex`.
* `check` names the changes in `expect.metadata` by their place among their actor's changes, as in `{"2@aa":{"time":"0","message":"Second"}}`. All changes must be listed.
* `rescue` takes `data` and `drop`, or `file` and `sha256`, like `load`. It requires an error with `"rejects":true`.
* `save` and `changes` bind results with `as`. For `save`, optional `same` names an earlier save that must hold the same bytes. For `changes`, optional `since` names a checkpoint, defaulting to empty heads. Optional `count` asserts batch length.
* `connect` takes a peer document, which must exist, and an optional `state` naming a `saveSync` step. Both documents must connect to each other before either sends. `send` binds its message with `as`, and optional `quiet` asserts whether there is nothing to send. Optional `smallerThan` names an earlier `send` whose message must be larger. `receive` takes a message's name as `data`, or a literal message as `hex`, which stands outside the connection's order. `setReadOnly` needs an open connection. It does nothing if that `send` had nothing to say, and a `send` with `"quiet":true` leaves nothing to receive. `sync` exchanges messages between `doc` and `peer` until neither has more to send, with both sides sending at once. It needs every earlier message to have arrived, and fails if they have not settled after 100 rounds. It does not compare the documents, so follow it with a `check` that uses `same`.
* `edit`, `merge`, `apply`, `receive` and `loadIncremental` can name a check as `patches`. It must show the document as it is just before the step. The runner asks for patches, applies them to that check and compares the result with the document. `diff` does the same between two checks, `before` and `after`, in either order.
* `saveIncremental` binds its piece with `as`. Optional `since` names a checkpoint, and `quiet` asserts whether there was nothing to save. `load`, `rejectLoad` and `loadIncremental` take one saved name as `data`, or an array of names whose bytes the runner joins. Optional `drop` leaves out that many bytes at the end, like a write that was cut short.
* Load and apply take a binding name as `data`. Load may alternatively supply `file` (relative to `fixtures/upstream/`) and `sha256` to import a static upstream binary without regenerating it. Optional apply `indices` selects zero-based entries in the given order, permitting repeats. `rejectLoad` supplies literal `hex` (or `file` and `sha256`) and a fresh name and actor. It requires a load error. `edit`, `position`, `apply` and `loadIncremental` require an error with `"rejects":true`. `apply` can take literal changes as an array in `hex`, and must do so there, where `loadIncremental` takes literal bytes. Follow it with a `check` that uses `same`, to show that nothing changed. A crash or malformed response fails the run.
* Names are resolved by the runner before sending requests. No adapter needs a scenario parser.
