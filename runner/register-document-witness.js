// A witness for the scheduled one-operation changes, not a general decoder.
// The transactions (including hashes) are trusted vector inputs, never exports
// from either adapter. No companion batch or reference document is needed.
import { documentColumns, invalid, lookup } from "./read-reconstruction.js"

const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i])
const id = tx => `${tx.start}@${tx.actor}`
const compareId = (a, b) => a.start - b.start || Buffer.from(a.actor, "hex").compare(Buffer.from(b.actor, "hex"))

// The register profile has no object field. In the map profile, order by
// creation ID, not path or visibility: even detached maps keep their rows.
function keyedRows(transactions, objects) {
  const parents = new Map([["_root", { start: 0, actor: "" }]])
  if (objects) for (const tx of transactions) if (tx.action === "makeMap") parents.set(id(tx), tx)
  const parent = tx => parents.get(objects ? tx.object : "_root")
  const rows = transactions.filter(tx => tx.action === "put" || (objects && tx.action === "makeMap"))
  return rows.sort((a, b) => compareId(parent(a), parent(b)) ||
    Buffer.from(a.key).compare(Buffer.from(b.key)) || compareId(a, b))
}

// The list's creation, then each slot: its insertion, its puts by ID, and every
// slot inserted after it, larger sibling IDs first. Deleted slots keep their
// rows. This tree walk is independent of the model's left-to-right scan.
function listRows(transactions) {
  const visit = elem => transactions.filter(tx => tx.action === "insert" && tx.elem === elem)
    .sort((a, b) => compareId(b, a))
    .flatMap(slot => [slot, ...transactions.filter(tx => tx.action === "put" && tx.elem === id(slot)).sort(compareId),
      ...visit(id(slot))])
  const rows = [...transactions.filter(tx => tx.action === "makeList"), ...visit("_head")]
  if (rows.length !== transactions.filter(tx => tx.action !== "del").length) throw Error("expected one tree of list transactions")
  return rows
}

function verifyRows(get, actors, transactions, profile) {
  const rows = profile === "list" ? listRows(transactions) : keyedRows(transactions, profile === "map")
  if (get(0x15).length !== rows.length) invalid(profile === "register" ? "register put count" : `${profile} operation count`)
  function reference(index = null, counter = null, name) {
    if ((index === null) !== (counter === null)) invalid(`partial ${name} ID`)
    return index === null ? null : `${counter}@${lookup(actors, index, `${name} actor`)}`
  }
  let offset = 0
  for (const [i, row] of rows.entries()) {
    const actor = lookup(actors, get(0x21)[i], "operation actor")
    if (actor !== row.actor || get(0x23)[i] !== BigInt(row.start)) invalid(`expected ${row.action} ${id(row)}`)
    if (profile !== "register") {
      const object = reference(get(0x01)[i], get(0x02)[i], "object") ?? "_root"
      if (object !== row.object) invalid(`wrong object for ${id(row)}`)
    }
    if (profile === "list") {
      // An insertion names its anchor, a put its own slot. Counter zero without
      // an actor is the head; only the list's own creation has no element.
      const index = get(0x11)[i] ?? null, counter = get(0x13)[i]
      const elem = index === null && counter === 0n ? "_head" : reference(index, counter, "element")
      if (elem !== (row.elem ?? null)) invalid(`wrong element for ${id(row)}`)
      if (get(0x34)[i] !== (row.action === "insert")) invalid(`wrong insert flag for ${id(row)}`)
    }
    if (get(0x15)[i] !== (row.key ?? null)) invalid(`wrong key for ${id(row)}`)
    const action = { makeMap: 0n, makeList: 2n }[row.action] ?? 1n
    const tag = action !== 1n || row.value.null === null ? 0n : row.value.bool ? 2n : 1n
    if (get(0x42)[i] !== action || get(0x56)[i] !== tag) invalid(`wrong assignment for ${id(row)}`)

    // Deletes have no physical row. Each must appear as a successor of
    // precisely the assignments it removed, even if their values were equal.
    // Keyed profiles accept each group in any order. Lists require ID order.
    const expected = transactions.filter(tx => tx.pred.includes(id(row))).sort(compareId).map(id)
    if (get(0x80)[i] !== BigInt(expected.length)) invalid(`wrong successor count for ${id(row)}`)
    const actual = []
    for (let n = 0; n < expected.length; n++, offset++) {
      const index = lookup(get(0x81), offset, "successor")
      const actor = lookup(actors, index, "successor actor")
      const counter = lookup(get(0x83), offset, "successor counter")
      actual.push(`${counter}@${actor}`)
    }
    if (!same(actual.toSorted(), expected.toSorted())) invalid(`wrong successors for ${id(row)}`)
    if (profile === "list" && !same(actual, expected)) invalid(`successor order for ${id(row)}`)
  }
  if (get(0x81).length !== offset || get(0x83).length !== offset) invalid("extra successor data")
}

function verifyDocument(hex, transactions, profile) {
  const { changes, actors, get, checkHeads } = documentColumns(hex, profile)
  if (!same(actors, [...new Set(transactions.map(tx => tx.actor))].sort())) invalid(`${profile} actors`)
  if (changes.length !== transactions.length) invalid(`${profile} change count`)
  verifyRows(get, actors, transactions, profile)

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
  verifyDocument(hex, transactions, "register")
}

export function verifyMapDocument(hex, transactions) {
  verifyDocument(hex, transactions, "map")
}

// One root list of null and Boolean items, as scheduled by list-model.js.
export function verifyListDocument(hex, transactions) {
  verifyDocument(hex, transactions, "list")
}
