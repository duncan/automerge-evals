// A witness for the scheduled one-operation changes, not a general decoder.
// The transactions (including hashes) are trusted vector inputs, never exports
// from either adapter. No companion batch or reference document is needed.
import { sleb } from "./format.js"
import { documentColumns, invalid, lookup } from "./read-reconstruction.js"

const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i])
const id = tx => `${tx.start}@${tx.actor}`
export const compareId = (a, b) => a.start - b.start || Buffer.from(a.actor, "hex").compare(Buffer.from(b.actor, "hex"))

// The root profiles have no object field. In the map profile, order by creation
// ID, not path or visibility: even detached maps keep their rows. An increment
// has its own row at its own ID, not beside the assignments it names.
function keyedRows(transactions, profile) {
  const objects = profile === "map"
  const parents = new Map([["_root", { start: 0, actor: "" }]])
  if (objects) for (const tx of transactions) if (tx.action === "makeMap") parents.set(id(tx), tx)
  const parent = tx => parents.get(objects ? tx.object : "_root")
  const rows = transactions.filter(tx => tx.action === "put" ||
    (objects && tx.action === "makeMap") || (profile === "counter" && tx.action === "inc"))
  return rows.sort((a, b) => compareId(parent(a), parent(b)) ||
    Buffer.from(a.key).compare(Buffer.from(b.key)) || compareId(a, b))
}

// The list's creation, then each slot: its insertion, its puts by ID, and every
// slot inserted after it, larger sibling IDs first. Deleted slots keep their
// rows. This tree walk is independent of the model's left-to-right scan.
// With counters, a slot's increments take their places by ID among its puts.
// Without them, a scheduled increment has no row and fails the count below.
function listRows(transactions, updates) {
  const visit = elem => transactions.filter(tx => tx.action === "insert" && tx.elem === elem)
    .sort((a, b) => compareId(b, a))
    .flatMap(slot => [slot, ...transactions.filter(tx => updates.includes(tx.action) && tx.elem === id(slot)).sort(compareId),
      ...visit(id(slot))])
  const rows = [...transactions.filter(tx => tx.action === "makeList"), ...visit("_head")]
  if (rows.length !== transactions.filter(tx => tx.action !== "del").length) throw Error("expected one tree of list transactions")
  return rows
}

// Metadata is the payload length above a type tag. A counter keeps the base it
// was assigned, never a total, and an increment stores a plain integer. Any other
// scheduled type is an error here, not in the save.
function storedValue({ action, value, delta }) {
  const [[type, payload]] = action === "inc" ? [["int", delta]]
    : action === "makeMap" || action === "makeList" ? [["null", null]] : Object.entries(value)
  if (type === "null") return { meta: 0n, bytes: Buffer.alloc(0) }
  if (type === "bool") return { meta: payload ? 2n : 1n, bytes: Buffer.alloc(0) }
  const bytes = sleb(payload)
  return { meta: BigInt(bytes.length * 16 + { int: 4, counter: 8 }[type]), bytes }
}

// Values and successor IDs have columns of their own, divided among the rows in
// file order. Each row takes its part in turn, and nothing may be left over.
export function rowReader(get, actors) {
  const raw = Buffer.from(get(0x57))
  let offset = 0, rawOffset = 0
  return {
    reference(index = null, counter = null, name) {
      if ((index === null) !== (counter === null)) invalid(`partial ${name} ID`)
      return index === null ? null : `${counter}@${lookup(actors, index, `${name} actor`)}`
    },
    value(row, bytes) {
      if (!raw.subarray(rawOffset, rawOffset += bytes.length).equals(bytes)) invalid(`wrong value for ${row}`)
    },
    successors(row, count, expected, ordered) {
      if (count !== BigInt(expected.length)) invalid(`wrong successor count for ${row}`)
      const actual = []
      for (let n = 0; n < expected.length; n++, offset++) {
        const index = lookup(get(0x81), offset, "successor")
        const actor = lookup(actors, index, "successor actor")
        const counter = lookup(get(0x83), offset, "successor counter")
        actual.push(`${counter}@${actor}`)
      }
      if (!same(actual.toSorted(), expected.toSorted())) invalid(`wrong successors for ${row}`)
      if (ordered && !same(actual, expected)) invalid(`successor order for ${row}`)
    },
    end() {
      if (get(0x81).length !== offset || get(0x83).length !== offset) invalid("extra successor data")
      if (raw.length !== rawOffset) invalid("extra value data")
    },
  }
}

function verifyRows(get, actors, transactions, profile) {
  const list = profile === "list" || profile === "list-counter"
  const rows = list ? listRows(transactions, profile === "list" ? ["put"] : ["put", "inc"]) : keyedRows(transactions, profile)
  if (get(0x15).length !== rows.length) invalid(profile === "register" ? "register put count" : `${profile} operation count`)
  const read = rowReader(get, actors), { reference } = read
  const nested = profile === "map" || list
  const ordered = profile === "counter" || list
  for (const [i, row] of rows.entries()) {
    const actor = lookup(actors, get(0x21)[i], "operation actor")
    if (actor !== row.actor || get(0x23)[i] !== BigInt(row.start)) invalid(`expected ${row.action} ${id(row)}`)
    if (nested) {
      const object = reference(get(0x01)[i], get(0x02)[i], "object") ?? "_root"
      if (object !== row.object) invalid(`wrong object for ${id(row)}`)
    }
    if (list) {
      // An insertion names its anchor, a put or increment its own slot. Counter
      // zero without an actor is the head; only the list's creation has no element.
      const index = get(0x11)[i] ?? null, counter = get(0x13)[i]
      const elem = index === null && counter === 0n ? "_head" : reference(index, counter, "element")
      if (elem !== (row.elem ?? null)) invalid(`wrong element for ${id(row)}`)
      if (get(0x34)[i] !== (row.action === "insert")) invalid(`wrong insert flag for ${id(row)}`)
    }
    if (get(0x15)[i] !== (row.key ?? null)) invalid(`wrong key for ${id(row)}`)
    const action = { makeMap: 0n, makeList: 2n, inc: 5n }[row.action] ?? 1n
    const { meta, bytes } = storedValue(row)
    if (get(0x42)[i] !== action || get(0x56)[i] !== meta) invalid(`wrong assignment for ${id(row)}`)
    read.value(id(row), bytes)

    // Deletes have no physical row. Each must appear as a successor of
    // precisely the assignments it removed, even if their values were equal.
    // Registers and maps accept each group in any order. Lists and counters
    // require ID order. A counter's increments are successors too, so only the
    // deletes and replacements among them end it.
    const expected = transactions.filter(tx => tx.pred.includes(id(row))).sort(compareId).map(id)
    read.successors(id(row), get(0x80)[i], expected, ordered)
  }
  read.end()
}

// By default each change has one operation, so the stored maximum is also the
// start, and a dependency group may be in any order. A profile can supply its own
// rows and maximum, and require each group in the order of the change's hashes.
export function verifyDocument(hex, transactions, profile, options = {}) {
  const { rows = verifyRows, maximum = tx => tx.start, orderedDependencies = false } = options
  const { changes, actors, get, checkHeads, expanded } = documentColumns(hex, profile, options)
  if (!same(actors, [...new Set(transactions.map(tx => tx.actor))].sort())) invalid(`${profile} actors`)
  if (changes.length !== transactions.length) invalid(`${profile} change count`)
  rows(get, actors, transactions, profile)

  // Identify rows by author and sequence, not by sibling delivery order.
  const remaining = new Set(transactions)
  const tips = new Set()
  for (const [i, change] of changes.entries()) {
    const tx = transactions.find(tx => tx.actor === change.actor && tx.seq === change.seq)
    if (!remaining.delete(tx)) invalid(`unknown or duplicate ${profile} change`)
    if (change.maxOp !== maximum(tx)) invalid(`wrong maximum for ${id(tx)}`)
    const deps = change.deps.map(index => {
      if (index >= i) invalid("out-of-order dependency")
      return lookup(changes, index, "dependency").hash
    })
    if (!same(deps.toSorted(), tx.deps)) invalid(`wrong dependencies for ${id(tx)}`)
    if (orderedDependencies && !same(deps, tx.deps)) invalid(`dependency order for ${id(tx)}`)
    change.hash = tx.hash
    for (const dep of deps) tips.delete(dep)
    tips.add(change.hash)
  }
  checkHeads([...tips].sort())
  return expanded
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

// Root registers of null, Boolean, integer and counter values, as scheduled by
// counter-model.js. The pinned products compress a column from 256 bytes, such
// as 52 of the widest values. Those saves are unsupported here, never passed.
export function verifyCounterDocument(hex, transactions) {
  verifyDocument(hex, transactions, "counter")
}

// One root list of null, Boolean, integer and counter items, as scheduled by
// list-counter-model.js. An increment names its slot as element, never the put
// it adds to, and is a successor of every assignment its author saw there: the
// counters it changed and the plain values it removed. Nothing in the file marks
// that difference. Saves with a compressed column are unsupported here, as above.
export function verifyListCounterDocument(hex, transactions) {
  verifyDocument(hex, transactions, "list-counter")
}

// The same history and rows, with any column of either directory stored plain or
// compressed. Return the plain specs of the compressed ones as numbers in file
// order, by directory: {history, operations}. Raw values are 0x57, not 0x5f.
// Which columns a product should compress is for the caller to judge.
export function verifyCompressedListCounterDocument(hex, transactions) {
  return verifyDocument(hex, transactions, "list-counter", { compressed: true })
}
