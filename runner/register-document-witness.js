// A witness for the scheduled one-operation changes, not a general decoder.
// The transactions (including hashes) are trusted vector inputs, never exports
// from either adapter. No companion batch or reference document is needed.
import { documentColumns, invalid, lookup } from "./read-reconstruction.js"

const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i])
const id = tx => `${tx.start}@${tx.actor}`
const compareId = (a, b) => a.start - b.start || Buffer.from(a.actor, "hex").compare(Buffer.from(b.actor, "hex"))

function verifyRows(get, actors, transactions, objects) {
  // The register profile has no object field. In the map profile, order by
  // creation ID, not path or visibility: even detached maps keep their rows.
  const parents = new Map([["_root", { start: 0, actor: "" }]])
  if (objects) for (const tx of transactions) if (tx.action === "makeMap") parents.set(id(tx), tx)
  const parent = tx => parents.get(objects ? tx.object : "_root")
  const rows = transactions.filter(tx => tx.action === "put" || (objects && tx.action === "makeMap"))
  rows.sort((a, b) => compareId(parent(a), parent(b)) ||
    Buffer.from(a.key).compare(Buffer.from(b.key)) || compareId(a, b))
  if (get(0x15).length !== rows.length) invalid(objects ? "map operation count" : "register put count")
  let offset = 0
  for (const [i, row] of rows.entries()) {
    const actor = lookup(actors, get(0x21)[i], "operation actor")
    if (actor !== row.actor || get(0x23)[i] !== BigInt(row.start)) invalid(`expected ${row.action} ${id(row)}`)
    if (objects) {
      const index = get(0x01)[i] ?? null, counter = get(0x02)[i] ?? null
      if ((index === null) !== (counter === null)) invalid("partial object ID")
      const object = index === null ? "_root" : `${counter}@${lookup(actors, index, "object actor")}`
      if (object !== row.object) invalid(`wrong object for ${id(row)}`)
    }
    if (get(0x15)[i] !== row.key) invalid(`wrong key for ${id(row)}`)
    const make = row.action === "makeMap"
    const tag = make || row.value.null === null ? 0n : row.value.bool ? 2n : 1n
    if (get(0x42)[i] !== (make ? 0n : 1n) || get(0x56)[i] !== tag) invalid(`wrong assignment for ${id(row)}`)

    // Deletes have no physical row. Each must appear as a successor of
    // precisely the assignments it removed, even if their values were equal.
    const expected = transactions.filter(tx => tx.pred.includes(id(row))).map(id)
    if (get(0x80)[i] !== BigInt(expected.length)) invalid(`wrong successor count for ${id(row)}`)
    const actual = []
    for (let n = 0; n < expected.length; n++, offset++) {
      const index = lookup(get(0x81), offset, "successor")
      const actor = lookup(actors, index, "successor actor")
      const counter = lookup(get(0x83), offset, "successor counter")
      actual.push(`${counter}@${actor}`)
    }
    if (!same(actual.sort(), expected.sort())) invalid(`wrong successors for ${id(row)}`)
  }
  if (get(0x81).length !== offset || get(0x83).length !== offset) invalid("extra successor data")
}

function verifyDocument(hex, transactions, objects) {
  const profile = objects ? "map" : "register"
  const { changes, actors, get, checkHeads } = documentColumns(hex, { successors: true, objects })
  if (!same(actors, [...new Set(transactions.map(tx => tx.actor))].sort())) invalid(`${profile} actors`)
  if (changes.length !== transactions.length) invalid(`${profile} change count`)
  verifyRows(get, actors, transactions, objects)

  // Identify rows by author and sequence, not by sibling delivery order.
  // One operation per change means the stored maximum is also the start.
  const remaining = new Set(transactions)
  const tips = new Set()
  for (const [i, change] of changes.entries()) {
    const tx = transactions.find(tx => tx.actor === change.actor && tx.seq === change.seq)
    if (!remaining.delete(tx)) invalid(`unknown or duplicate ${profile} change`)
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

export function verifyRegisterDocument(hex, transactions) {
  verifyDocument(hex, transactions, false)
}

export function verifyMapDocument(hex, transactions) {
  verifyDocument(hex, transactions, true)
}
