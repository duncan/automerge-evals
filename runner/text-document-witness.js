// A witness for saves of one unmarked root text, as scheduled by text-model.js
// or text-group-model.js: one or more splices per change, one scalar per
// insertion. The transactions (including hashes) are trusted vector inputs,
// never exports from either adapter. This is not a general decoder, and a real
// peer must still load each file.
import { invalid } from "./read-reconstruction.js"
import { compareId, rowReader, verifyDocument } from "./register-document-witness.js"

const head = "_head"
// The operations that take a place in the text. A mark takes two without any text.
const slots = { text: ["insert"], mark: ["insert", "markBegin", "markEnd"] }
const actions = { makeText: 4n, insert: 1n, markBegin: 7n, markEnd: 7n }

// The text's creation, then each scalar followed by everything inserted after
// it, larger sibling IDs first. A deleted scalar keeps its row and its place. A
// deletion has no row: it is a successor of the one insertion it names. This tree
// walk is independent of the model's left-to-right scan. A fault found here is in
// the schedule, not in the save, so it is a plain error without a kind.
function textRows(transactions, profile) {
  const expect = (condition, message) => { if (!condition) throw Error(`expected ${message}`) }
  const inserts = new Map(), children = new Map(), created = [], deletes = []
  for (const tx of transactions) for (const [i, op] of tx.ops.entries()) {
    const row = { ...op, actor: tx.actor, start: tx.start + i, successors: [] }
    expect(op.id === `${row.start}@${tx.actor}`, "consecutive operation IDs")
    if (op.action === "makeText" && !op.pred.length) created.push(row)
    else if (op.action === "del") deletes.push(row)
    else {
      expect(slots[profile].includes(op.action) && !op.pred.length, "only insertions and deletions in the text")
      if (op.action === "insert") expect([...op.value.str].length === 1 && op.value.str.isWellFormed(), "one scalar per insertion")
      inserts.set(op.id, row)
      if (!children.has(op.elem)) children.set(op.elem, [])
      children.get(op.elem).push(row)
    }
  }
  expect(created.length === (transactions.length ? 1 : 0), "a single text")
  const [text] = created
  for (const row of [...inserts.values(), ...deletes]) expect(row.object === text.id, "an operation on the text")
  for (const row of deletes.sort(compareId)) {
    expect(row.pred.length === 1 && row.pred[0] === row.elem && inserts.get(row.elem)?.action === "insert", "a deletion of one scalar")
    inserts.get(row.elem).successors.push(row.id)
  }
  const rows = [...created], open = []
  // The last row pushed is visited next, so push siblings in ascending order.
  const visit = elem => open.push(...(children.get(elem) ?? []).sort(compareId))
  visit(head)
  while (open.length) {
    const row = open.pop()
    rows.push(row)
    visit(row.id)
  }
  expect(rows.length === created.length + inserts.size, "one tree of insertions")
  return rows
}

// Metadata is the UTF-8 length above the string tag, even for an empty string.
// Null and the Booleans have a tag alone. The text itself is stored as null.
function metadata({ str, bool } = {}) {
  if (str !== undefined) return BigInt(Buffer.byteLength(str) * 16 + 6)
  return bool === undefined ? 0n : bool ? 2n : 1n
}

// Returns the expected rows, for the columns that only a marked text has.
export function verifyTextRows(get, actors, transactions, profile) {
  const rows = textRows(transactions, profile), read = rowReader(get, actors)
  if (get(0x15).length !== rows.length) invalid(`${profile} operation count`)
  for (const [i, { id, action, object, key = null, elem = null, value, successors }] of rows.entries()) {
    if (read.reference(get(0x21)[i], get(0x23)[i], "operation") !== id) invalid(`expected ${action} ${id}`)
    if ((read.reference(get(0x01)[i], get(0x02)[i], "object") ?? "_root") !== object) invalid(`wrong object for ${id}`)
    // Counter zero without an actor is the head. Only the text itself has no element.
    const index = get(0x11)[i] ?? null, counter = get(0x13)[i]
    const anchor = index === null && counter === 0n ? head : read.reference(index, counter, "element")
    if (anchor !== elem) invalid(`wrong element for ${id}`)
    if (get(0x34)[i] !== (action !== "makeText")) invalid(`wrong insert flag for ${id}`)
    if (get(0x15)[i] !== key) invalid(`wrong key for ${id}`)
    if (get(0x42)[i] !== actions[action] || get(0x56)[i] !== metadata(value)) invalid(`wrong operation for ${id}`)
    read.value(id, Buffer.from(value?.str ?? ""))
    read.successors(id, get(0x80)[i], successors, true)
  }
  read.end()
  return rows
}

// Rust 0.13.0 rebuilds a change, and so its hash, from its dependency indices in
// stored order, without sorting them:
// https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/op_set2/change/collector.rs#L209-L218
// So each group must follow the sorted hashes of the original change.
export const textOptions = {
  compressed: true, rows: verifyTextRows, maximum: tx => tx.start + tx.ops.length - 1, orderedDependencies: true,
}

// Any column of either directory may be plain or compressed. Return the plain
// specs of the compressed ones as numbers in file order, by directory:
// {history, operations}. This describes the file for later analysis. Whether a
// product should have compressed a column is no part of this check.
export function verifyTextDocument(hex, transactions) {
  return verifyDocument(hex, transactions, "text", textOptions)
}
