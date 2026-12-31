# Binary format rules

Automerge publishes a [draft of its binary format](https://automerge.org/automerge-binary-format-spec/). This page lists the rules in it that a file can follow or break, and how each pinned build compares. The summaries refer to [revision e24b307](https://github.com/automerge/automerge-binary-format-spec/tree/e24b3077eaeabf6c7eef0111d0175be0885a898f).

**The implementation wins.** The draft says that it is incomplete, and that any difference should be resolved in favor of the reference implementation. A difference here is a question for one or the other. It is not a failure, and it does not fail a run. The rules cover the file format only. The draft does not describe how concurrent edits combine.

* **Read:** the build opens files that follow the rule, keeps their content after a save, and rejects files that break it. [The files](../generators/format-rules.js) are built by [a small reader and writer](../runner/format.js) that does not use Automerge.
* **Write:** the same reader checks the files that the build saves from a short editing session.

For an independent check of a single exported root null or boolean write, see [Inspecting a fixture write](change-witness.md). That narrower profile is not part of the rules below.

In the table, ✓ means that the build follows the rule in every file tested. Otherwise it says what the build did: `rejects` a file that it should open, `accepts` a file that it should reject, `drops it` when content is lost after a save, `saves a damaged file` when the build cannot open what it saved, or `panics`. The adapters use each package's default way to load a file.

To compare another implementation, add it to a copy of [versions.json](../versions.json) and run `npm run --silent format-rules -- --manifest FILE`. On macOS, `npm run format-rules` rewrites this page, and CI checks that it is current.

<!-- results:start -->
| Rule | Checks | Rust 0.13.0 | Rust 0.12.0 | JavaScript 3.6.0 | JavaScript 3.5.0 | Swift 0.7.2 |
| --- | --- | --- | --- | --- | --- | --- |
| `chunk-magic` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `chunk-checksum` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `chunk-sequence` | read | ✓ | ✓ | ✓ | ✓ | ✓ |
| `empty-document` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `compressed-change` | read | ✓ | ✓ | ✓ | ✓ | ✓ |
| `change-trailing-bytes` | read | ✓ | ✓ | ✓ | ✓ | ✓ |
| `leb-shortest` (should) | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `leb-64-bit` (should) | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `unknown-action` | read | rejects | rejects | rejects | rejects | rejects |
| `change-column-uncompressed` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `compressed-column` | read | ✓ | ✓ | ✓ | ✓ | ✓ |
| `actor-order` | read, write | ✓ | accepts | ✓ | accepts | accepts |
| `head-order` | write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `missing-head-index` | read | ✓ | ✓ | ✓ | ✓ | ✓ |
| `head-hash` | read | ✓ | ✓ | ✓ | ✓ | ✓ |
| `column-order` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `column-unique` | read, write | accepts | accepts | accepts | accepts | accepts |
| `column-omit-empty` (should) | write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `column-equal-length` | read, write | ✓ | ✓ | ✓ | ✓ | accepts |
| `dependency-bounds` | read, write | panics | panics | panics | panics | panics |
| `sequence-complete` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `max-op-increases` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `operation-key` | read, write | ✓ | ✓ | ✓ | ✓ | panics |
| `group-length` | read, write | ✓ | ✓ | ✓ | ✓ | panics |
| `unknown-value` | read | ✓ | ✓ | ✓ | ✓ | ✓ |
| `invalid-utf8` (should) | read | rejects | rejects | rejects | rejects | rejects |
| `missing-value-column` | read | ✓ | ✓ | ✓ | ✓ | ✓ |
| `value-needs-metadata` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `unknown-column` | read | saves a damaged file, rejects, drops it | saves a damaged file, rejects, drops it | saves a damaged file, rejects, drops it | saves a damaged file, rejects, drops it | rejects, drops it |
| `key-order` | write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `object-order` | write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `document-no-deletes` | read, write | ✓ | ✓ | ✓ | ✓ | ✓ |
| `operation-has-change` | read, write | accepts | accepts | accepts | accepts | accepts |
| **Followed** |  | 27 of 33 | 26 of 33 | 27 of 33 | 26 of 33 | 23 of 33 |

Differences:

* `unknown-action` · Automerge refuses the whole file, so it cannot carry an operation from a newer version. Asked in [automerge-binary-format-spec#6](https://github.com/automerge/automerge-binary-format-spec/issues/6).
  * action 60: rejects (every build)
* `actor-order`
  * two actors out of order: accepts (Rust 0.12.0, JavaScript 3.5.0, Swift 0.7.2)
* `column-unique` · Automerge ignores a repeated column. In a change, it then saves a document that cannot be opened, as for `unknown-column`. Reported in [a comment on automerge#1844](https://github.com/automerge/automerge/issues/1844#issuecomment-8000312966).
  * the action column twice in a change: accepts (every build)
  * a column both compressed and not in a document: accepts (every build)
* `column-equal-length`
  * two actions for one operation in a document: accepts (Swift 0.7.2)
* `dependency-bounds` · Automerge panics. JavaScript and Swift report the panic as an error. Two crash files in [automerge#1714](https://github.com/automerge/automerge/pull/1714) have the same cause.
  * a dependency on change 7 of 2: panics (every build)
* `operation-key`
  * no key in a document: panics (Swift 0.7.2)
* `group-length`
  * one successor counted and none stored: panics (Swift 0.7.2)
* `invalid-utf8` · Automerge refuses the file. The draft itself doubts this rule. Asked in [automerge-binary-format-spec#6](https://github.com/automerge/automerge-binary-format-spec/issues/6).
  * the byte ff: rejects (every build)
* `unknown-column` · Automerge drops the column but keeps the change's hash. It accepts a change with an unknown column, then saves a document that cannot be opened. It also drops unknown change columns when it saves a document. Reported in [automerge#1844](https://github.com/automerge/automerge/issues/1844).
  * an unknown column in a change: saves a damaged file (Rust 0.13.0, Rust 0.12.0, JavaScript 3.6.0, JavaScript 3.5.0)
  * an unknown operation column in a document: rejects (every build)
  * an unknown change column in a document: drops it (every build)
  * an unknown column in a change: rejects (Swift 0.7.2)
* `operation-has-change` · Automerge applies an orphan operation or deletion even though no change contains it. Reported in [automerge#1845](https://github.com/automerge/automerge/issues/1845).
  * an operation after the last change: accepts (every build)
  * a deletion after the last change: accepts (every build)

Rules:

* `chunk-magic` · Chunks · Reject a chunk that does not start with the magic bytes.
* `chunk-checksum` · Chunks · Reject a chunk whose checksum does not match.
* `chunk-sequence` · File structure · Read every chunk in a file.
* `empty-document` · Document Chunk · A document with no changes is the 14 bytes that the draft gives.
* `compressed-change` · Compressed Change Chunk · Read a compressed change, whose checksum and hash are those of the uncompressed change.
* `change-trailing-bytes` · Change Chunk · Keep any bytes that follow a change's columns.
* `leb-shortest` · uLEB and LEB · Write integers in their shortest form, and reject longer ones.
* `leb-64-bit` · uLEB and LEB · Reject integers that need more than 64 bits.
* `unknown-action` · Action · Keep operations with unknown actions.
* `change-column-uncompressed` · Column Specification · Reject compressed columns in a change.
* `compressed-column` · Column Specification · Read compressed columns in a document.
* `actor-order` · Array of Actor IDs · Store actor IDs in order, and reject a document that does not.
* `head-order` · Document Chunk · Store heads in order. Reading is not tested: The draft does not say to reject other orders.
* `missing-head-index` · Heads Index · Read old documents without an index of heads.
* `head-hash` · Hash verification · Reject a document whose heads are not the hashes of its changes.
* `column-order` · Column Metadata · Store columns in the order of their specifications.
* `column-unique` · Column Metadata · Reject two columns with the same ID and type, even if one is compressed.
* `column-omit-empty` · Column Metadata · Leave out columns that hold only nulls. Reading is not tested: The draft does not say to reject them.
* `column-equal-length` · Column Data · All columns have the same number of rows.
* `dependency-bounds` · Change Columns · Reject a dependency on a change that is not in the document.
* `sequence-complete` · Change Columns · Reject a document that lacks one of an actor's changes.
* `max-op-increases` · Change Columns · Reject a document in which an actor's largest operation counter does not grow.
* `operation-key` · Operation Columns · Reject an operation with neither a string key nor an element ID.
* `group-length` · Group Column · Reject a group whose columns hold fewer values than it counts.
* `unknown-value` · Value Metadata Column · Keep values of unknown types.
* `invalid-utf8` · Value Metadata Column · Replace a string that is not valid UTF-8 with U+FFFD.
* `missing-value-column` · Value Column · Treat a missing value column as empty.
* `value-needs-metadata` · Value Column · Reject a value column without its metadata.
* `unknown-column` · Unknown columns · Keep unknown columns.
* `key-order` · Ordering of operations · Store the keys of a map in the order of their UTF-8 bytes. Reading is not tested: The draft leaves open whether to reject other orders.
* `object-order` · Ordering of operations · Store the operations of each object together, in the order of the objects' IDs. Reading is not tested: The draft leaves open whether to reject other orders.
* `document-no-deletes` · Successors and omitting deletes · Reject a document that stores a deletion as an operation.
* `operation-has-change` · Calculating predecessors · Reject an operation that belongs to no change.
<!-- results:end -->
