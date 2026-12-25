// The rules in Automerge's binary format draft, with files that follow or break each one.
// Wording here is a summary. The draft is authoritative, and it gives way to the reference
// implementation where the two differ.
import { DEFLATE, changeBody, changeHash, chunk, compressedChange, documentBody, rle, sleb, uleb } from "../runner/format.js"
import { deflateRawSync } from "node:zlib"

export const SPEC = "https://automerge.org/automerge-binary-format-spec/"
export const REVISION = "e24b3077eaeabf6c7eef0111d0175be0885a898f"

const X = { key: "x" }
const file = (...chunks) => Buffer.concat(chunks)

// One change that sets x to true, alone or in a document.
const change = (o = {}, ops = [X]) => chunk(1, changeBody(ops, o))
const oneChange = [{ seq: 1, maxOp: 1 }]
const oneOp = [{ ...X, id: [0, 1] }]
const head = (o = {}, ops = [X]) => changeHash(changeBody(ops, o))
const document = (o = {}, changes = oneChange, ops = oneOp) =>
  chunk(0, documentBody(changes, ops, { heads: [head()], ...o }))

// Two changes by one actor: x, then y.
const second = (o = {}) => ({ seq: 2, start: 2, deps: [head()], ...o })
const Y = { key: "y" }
const twoOps = [...oneOp, { ...Y, id: [0, 2] }]
const twoChanges = [...oneChange, { seq: 2, maxOp: 2, deps: [0] }]
const twoHead = head(second(), [Y])
const twoDocument = (changes = twoChanges, ops = twoOps, o = {}) => document({ heads: [twoHead], ...o }, changes, ops)

// bb deletes x. Its change names 1@aa as predecessor, while the document records 2@bb as successor.
const deleteHead = head(
  { actor: "bb", others: ["aa"], start: 2, deps: [head()] },
  [{ ...X, action: 3, meta: 0, links: [[1, 1]] }],
)
const deletedDocument = document(
  { actors: ["aa", "bb"], heads: [deleteHead] },
  [...oneChange, { actor: 1, seq: 1, maxOp: 2, deps: [0] }],
  [{ ...oneOp[0], links: [[1, 2]] }],
)

const x = { x: { bool: true } }
const xy = { ...x, y: { bool: true } }
const good = (name, bytes, heads, state) => ({ name, bytes, heads, state })
const bad = (name, bytes) => ({ name, bytes })
const goodChange = good("one change", change(), [head()], x)
const goodDocument = good("one document", document(), [head()], x)
const goodTwo = good("two changes", twoDocument(), [twoHead], xy)

const add = (...columns) => (list) => [...list, ...columns].sort(([a], [b]) => a - b)
const replace = (spec, data) => (list) => list.map((c) => (c[0] === spec ? [spec, data] : c))
const without = (spec) => (list) => list.filter((c) => c[0] !== spec)
// Swap the last two columns that are written. Those without data are left out of the file.
const swapLast = (list) => {
  const used = list.filter(([, data]) => data)
  return [...used.slice(0, -2), used.at(-1), used.at(-2)]
}
const one = (n) => rle([n], uleb)
const kept = (name, o, ops, state) => good(name, change(o, ops), [head(o, ops)], state)

// state: what an adapter reports, or undefined if the protocol cannot express it.
// keeps: what must still be in a document that is loaded and saved.
// note: how the reference implementation differs, for rules that it does not follow. Link the upstream report, if any.
// level: "must" or "should", as the draft words it. In the draft, only capitals are formal.
export const RULES = [
  {
    id: "chunk-magic", section: "Chunks", level: "must",
    text: "Reject a chunk that does not start with the magic bytes.",
    read: [goodChange, bad("wrong magic bytes", file(Buffer.from("856f4a84", "hex"), change().subarray(4)))],
    write: true,
  },
  {
    id: "chunk-checksum", section: "Chunks", level: "must",
    text: "Reject a chunk whose checksum does not match.",
    read: [goodDocument, bad("wrong checksum", chunk(0, documentBody(oneChange, oneOp, { heads: [head()] }), { checksum: Buffer.alloc(4) }))],
    write: true,
  },
  {
    id: "chunk-sequence", section: "File structure", level: "must",
    text: "Read every chunk in a file.",
    read: [
      good("a document, then a change", file(document(), change(second(), [Y])), [twoHead], xy),
      good("two changes", file(change(), change(second(), [Y])), [twoHead], xy),
    ],
  },
  {
    id: "empty-document", section: "Document Chunk", level: "must",
    text: "A document with no changes is the 14 bytes that the draft gives.",
    read: [good("the empty document", Buffer.from("856f4a83b81a95440004" + "00000000", "hex"), [], {})],
    write: true,
  },
  {
    id: "compressed-change", section: "Compressed Change Chunk", level: "must",
    text: "Read a compressed change, whose checksum and hash are those of the uncompressed change.",
    read: [
      good("a compressed change", compressedChange(changeBody([X])), [head()], x),
      bad("a checksum of the compressed bytes", chunk(2, deflateRawSync(changeBody([X])))),
    ],
  },
  {
    id: "change-trailing-bytes", section: "Change Chunk", level: "must",
    text: "Keep any bytes that follow a change's columns.",
    read: [kept("trailing bytes", { trailing: Buffer.from("010203", "hex") }, [X], x)],
  },
  {
    id: "leb-shortest", section: "uLEB and LEB", level: "should",
    text: "Write integers in their shortest form, and reject longer ones.",
    read: [
      goodChange,
      bad("a sequence number in two bytes", change({ seqBytes: Buffer.from("8100", "hex") })),
      bad("a time in two bytes", change({ timeBytes: Buffer.from("8000", "hex") })),
      bad("a negative time in two bytes", change({ timeBytes: Buffer.from("ff7f", "hex") })),
      bad("a chunk length in two bytes", chunk(1, changeBody([X]), { length: Buffer.from([changeBody([X]).length | 128, 0]) })),
    ],
    write: true,
  },
  {
    id: "leb-64-bit", section: "uLEB and LEB", level: "should",
    text: "Reject integers that need more than 64 bits.",
    read: [
      good("a time of 2^53 - 1", change({ time: 2n ** 53n - 1n }), [head({ time: 2n ** 53n - 1n })], x),
      bad("a sequence number of 2^64", change({ seqBytes: uleb(2n ** 64n) })),
      bad("a time of 2^63", change({ timeBytes: sleb(2n ** 63n) })),
    ],
    write: true,
  },
  {
    id: "unknown-action", section: "Action", level: "must",
    text: "Keep operations with unknown actions.",
    note: "Automerge refuses the whole file, so it cannot carry an operation from a newer version. Asked in [automerge-binary-format-spec#6](https://github.com/automerge/automerge-binary-format-spec/issues/6).",
    read: [kept("action 60", {}, [X, { key: "z", action: 60 }], undefined)],
  },
  {
    id: "change-column-uncompressed", section: "Column Specification", level: "must",
    text: "Reject compressed columns in a change.",
    read: [
      goodChange,
      bad("a compressed key column", change({ edit: (l) => l.map(([s, d]) => (s === 21 ? [s | DEFLATE, deflateRawSync(d)] : [s, d])) })),
    ],
    write: true,
  },
  {
    id: "compressed-column", section: "Column Specification", level: "must",
    text: "Read compressed columns in a document.",
    read: [good("a compressed key column", document({ edit: (l) => l.map(([s, d]) => (s === 21 ? [s | DEFLATE, deflateRawSync(d)] : [s, d])) }), [head()], x)],
  },
  {
    id: "actor-order", section: "Array of Actor IDs", level: "must",
    text: "Store actor IDs in order, and reject a document that does not.",
    read: (() => {
      const later = { actor: "bb", seq: 1, start: 2, deps: [head()] }
      const heads = [head(later, [Y])]
      const build = (actors, a, b) =>
        document({ actors, heads }, [{ actor: a, seq: 1, maxOp: 1 }, { actor: b, seq: 1, maxOp: 2, deps: [0] }], [{ ...X, id: [a, 1] }, { ...Y, id: [b, 2] }])
      return [good("two actors in order", build(["aa", "bb"], 0, 1), heads, xy), bad("two actors out of order", build(["bb", "aa"], 1, 0))]
    })(),
    write: true,
  },
  {
    id: "head-order", section: "Document Chunk", level: "must",
    text: "Store heads in order.",
    untested: "The draft does not say to reject other orders.",
    write: true,
  },
  {
    id: "missing-head-index", section: "Heads Index", level: "must",
    text: "Read old documents without an index of heads.",
    read: [good("no index", document({ index: [] }), [head()], x)],
  },
  {
    id: "head-hash", section: "Hash verification", level: "must",
    text: "Reject a document whose heads are not the hashes of its changes.",
    read: [goodDocument, bad("a head with a wrong hash", document({ heads: ["11".repeat(32)] }))],
  },
  {
    id: "column-order", section: "Column Metadata", level: "must",
    text: "Store columns in the order of their specifications.",
    read: [
      goodDocument,
      bad("two columns swapped in a change", change({ edit: swapLast })),
      bad("two columns swapped in a document", document({ edit: swapLast })),
    ],
    write: true,
  },
  {
    id: "column-unique", section: "Column Metadata", level: "must",
    text: "Reject two columns with the same ID and type, even if one is compressed.",
    note: "Automerge ignores a repeated column. In a change, it then saves a document that cannot be opened, as for `unknown-column`. Reported in [a comment on automerge#1844](https://github.com/automerge/automerge/issues/1844#issuecomment-8000312966).",
    read: [
      goodDocument,
      bad("the action column twice in a change", change({ edit: add([66, one(1)]) })),
      bad("a group column twice in a change", change({ edit: add([112, one(0)]) })),
      bad("a column both compressed and not in a document", document({ edit: (l) => l.flatMap(([s, d]) => (s === 66 ? [[s, d], [s | DEFLATE, deflateRawSync(d)]] : [[s, d]])) })),
    ],
    write: true,
  },
  {
    id: "column-omit-empty", section: "Column Metadata", level: "should",
    text: "Leave out columns that hold only nulls.",
    untested: "The draft does not say to reject them.",
    write: true,
  },
  {
    id: "column-equal-length", section: "Column Data", level: "must",
    text: "All columns have the same number of rows.",
    read: [
      goodChange,
      bad("two actions for one operation in a change", change({ edit: replace(66, rle([1, 1], uleb)) })),
      bad("two actions for one operation in a document", document({ edit: replace(66, rle([1, 1], uleb)) })),
    ],
    write: true,
  },
  {
    id: "dependency-bounds", section: "Change Columns", level: "must",
    text: "Reject a dependency on a change that is not in the document.",
    note: "Automerge panics. JavaScript and Swift report the panic as an error. Two crash files in [automerge#1714](https://github.com/automerge/automerge/pull/1714) have the same cause.",
    read: [goodTwo, bad("a dependency on change 7 of 2", twoDocument([oneChange[0], { ...twoChanges[1], deps: [7] }]))],
    write: true,
  },
  {
    id: "sequence-complete", section: "Change Columns", level: "must",
    text: "Reject a document that lacks one of an actor's changes.",
    read: (() => {
      const build = (seq) => {
        const o = second({ seq })
        return document({ heads: [head(o, [Y])] }, [oneChange[0], { ...twoChanges[1], seq }], twoOps)
      }
      return [goodTwo, bad("sequence numbers 1 and 3", build(3)), bad("sequence number 1 twice", build(1))]
    })(),
    write: true,
  },
  {
    id: "max-op-increases", section: "Change Columns", level: "must",
    text: "Reject a document in which an actor's largest operation counter does not grow.",
    read: [goodTwo, bad("the same counter twice", twoDocument([{ seq: 1, maxOp: 2 }, twoChanges[1]]))],
    write: true,
  },
  {
    id: "operation-key", section: "Operation Columns", level: "must",
    text: "Reject an operation with neither a string key nor an element ID.",
    read: [goodChange, bad("no key in a change", change({ edit: without(21) })), bad("no key in a document", document({ edit: without(21) }))],
    write: true,
  },
  {
    id: "group-length", section: "Group Column", level: "must",
    text: "Reject a group whose columns hold fewer values than it counts.",
    read: [
      goodChange,
      bad("one predecessor counted and none stored", change({ edit: replace(112, one(1)) })),
      bad("one successor counted and none stored", document({ edit: replace(128, one(1)) })),
    ],
    write: true,
  },
  {
    id: "unknown-value", section: "Value Metadata Column", level: "must",
    text: "Keep values of unknown types.",
    read: [{
      ...kept("a value of type 10", {}, [X, { key: "z", meta: 0x2a, value: "0102" }], undefined),
      keeps: ({ columns }) => columns.get(86).includes(0x2a) && Buffer.from(columns.get(87)).toString("hex") === "0102",
    }],
  },
  {
    id: "invalid-utf8", section: "Value Metadata Column", level: "should",
    text: "Replace a string that is not valid UTF-8 with U+FFFD.",
    note: "Automerge refuses the file. The draft itself doubts this rule. Asked in [automerge-binary-format-spec#6](https://github.com/automerge/automerge-binary-format-spec/issues/6).",
    read: [good("the byte ff", change({}, [{ ...X, meta: 0x16, value: "ff" }]), undefined, { x: { str: "\ufffd" } })],
  },
  {
    id: "missing-value-column", section: "Value Column", level: "must",
    text: "Treat a missing value column as empty.",
    read: [goodChange],
  },
  {
    id: "value-needs-metadata", section: "Value Column", level: "must",
    text: "Reject a value column without its metadata.",
    read: [goodChange, bad("values without metadata", change({ edit: (l) => add([87, Buffer.from("01", "hex")])(without(86)(l)) }))],
    write: true,
  },
  {
    id: "unknown-column", section: "Unknown columns", level: "must",
    text: "Keep unknown columns.",
    note: "Automerge drops the column but keeps the change's hash. It accepts a change with an unknown column, then saves a document that cannot be opened. It also drops unknown change columns when it saves a document. Reported in [automerge#1844](https://github.com/automerge/automerge/issues/1844).",
    read: [
      kept("an unknown column in a change", { extra: [[178, one(5)]] }, [X], x),
      good("an unknown operation column in a document", document({ extra: [[178, one(5)]], heads: [head({ extra: [[178, one(5)]] })] }), [head({ extra: [[178, one(5)]] })], x),
      {
        ...good("an unknown change column in a document", document({ extraChanges: [[178, one(5)]] }), [head()], x),
        keeps: ({ changes }) => changes.specs.includes(178),
      },
    ],
  },
  {
    id: "key-order", section: "Ordering of operations", level: "must",
    text: "Store the keys of a map in the order of their UTF-8 bytes.",
    untested: "The draft leaves open whether to reject other orders.",
    write: true,
  },
  {
    id: "object-order", section: "Ordering of operations", level: "must",
    text: "Store the operations of each object together, in the order of the objects' IDs.",
    untested: "The draft leaves open whether to reject other orders.",
    write: true,
  },
  {
    id: "document-no-deletes", section: "Successors and omitting deletes", level: "must",
    text: "Reject a document that stores a deletion as an operation.",
    read: [goodDocument, bad("a deletion", document({}, [{ seq: 1, maxOp: 2 }], [{ ...oneOp[0], links: [[0, 2]] }, { ...X, id: [0, 2], action: 3, meta: 0 }]))],
    write: true,
  },
  {
    id: "operation-has-change", section: "Calculating predecessors", level: "must",
    text: "Reject an operation that belongs to no change.",
    note: "Automerge applies an orphan operation or deletion even though no change contains it. Reported in [automerge#1845](https://github.com/automerge/automerge/issues/1845).",
    read: [
      goodDocument,
      good("a deletion by a second actor", deletedDocument, [deleteHead], {}),
      bad("an operation after the last change", document({}, oneChange, twoOps)),
      bad("a deletion after the last change", document({}, oneChange, [{ ...oneOp[0], links: [[0, 2]] }])),
    ],
    write: true,
  },
]
