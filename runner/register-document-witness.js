// A witness for the scheduled one-operation changes, not a general decoder.
// The transactions (including hashes) are trusted vector inputs, never exports
// from either adapter. No companion batch or reference document is needed.
import { documentColumns, invalid, lookup } from "./read-reconstruction.js"

const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i])
const id = tx => `${tx.start}@${tx.actor}`
const order = (a, b) => Buffer.from(a.key).compare(Buffer.from(b.key)) ||
  a.start - b.start || Buffer.from(a.actor, "hex").compare(Buffer.from(b.actor, "hex"))

function verifyPuts(get, actors, transactions) {
  const puts = transactions.filter(tx => tx.action === "put").sort(order)
  if (get(0x15).length !== puts.length) invalid("register put count")
  let offset = 0
  for (const [i, put] of puts.entries()) {
    const actor = lookup(actors, get(0x21)[i], "operation actor")
    if (actor !== put.actor || get(0x23)[i] !== BigInt(put.start)) invalid(`expected put ${id(put)}`)
    if (get(0x15)[i] !== put.key) invalid(`wrong key for ${id(put)}`)
    const tag = put.value.null === null ? 0n : put.value.bool ? 2n : 1n
    if (get(0x42)[i] !== 1n || get(0x56)[i] !== tag) invalid(`wrong assignment for ${id(put)}`)

    // Deletes have no physical row. Each must appear as a successor of
    // precisely the assignments it removed, even if their values were equal.
    const expected = transactions.filter(tx => tx.pred.includes(id(put))).map(id)
    if (get(0x80)[i] !== BigInt(expected.length)) invalid(`wrong successor count for ${id(put)}`)
    const actual = []
    for (let n = 0; n < expected.length; n++, offset++) {
      const index = lookup(get(0x81), offset, "successor")
      const actor = lookup(actors, index, "successor actor")
      const counter = lookup(get(0x83), offset, "successor counter")
      actual.push(`${counter}@${actor}`)
    }
    if (!same(actual.sort(), expected.sort())) invalid(`wrong successors for ${id(put)}`)
  }
  if (get(0x81).length !== offset || get(0x83).length !== offset) invalid("extra successor data")
}

export function verifyRegisterDocument(hex, transactions) {
  const { changes, actors, get, checkHeads } = documentColumns(hex, { successors: true })
  if (!same(actors, [...new Set(transactions.map(tx => tx.actor))].sort())) invalid("register actors")
  if (changes.length !== transactions.length) invalid("register change count")
  verifyPuts(get, actors, transactions)

  // Identify rows by author and sequence, not by sibling delivery order.
  // One operation per change means the stored maximum is also the start.
  const remaining = new Set(transactions)
  const tips = new Set()
  for (const [i, change] of changes.entries()) {
    const tx = transactions.find(tx => tx.actor === change.actor && tx.seq === change.seq)
    if (!remaining.delete(tx)) invalid("unknown or duplicate register change")
    if (change.maxOp !== tx.start) invalid(`wrong maximum for ${id(tx)}`)
    const deps = change.deps.map(index => {
      if (index >= i) invalid("out-of-order dependency")
      return lookup(changes, index, "dependency").hash
    }).sort()
    if (!same(deps, tx.deps)) invalid(`wrong dependencies for ${id(tx)}`)
    change.hash = tx.hash
    for (const dep of deps) tips.delete(dep)
    tips.add(change.hash)
  }
  checkHeads([...tips].sort())
}
