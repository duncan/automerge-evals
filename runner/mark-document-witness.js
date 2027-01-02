// A witness for saves of one root text with marks, as scheduled by mark-model.js:
// one splice, mark or unmark per change, or an ordered group of them. The
// transactions (including hashes) are trusted vector inputs, never exports from
// either adapter. This is not a general decoder, and a real peer must still load
// each file.
import { invalid } from "./read-reconstruction.js"
import { verifyDocument } from "./register-document-witness.js"
import { textOptions, verifyTextRows } from "./text-document-witness.js"

// The end of a mark names nothing and closes the begin with the ID before its
// own. So each begin needs its end next in the same change, wherever their rows
// lie. As for texts, a fault in the schedule is a plain error without a kind.
function checkPairs(transactions) {
  const expect = (condition, message) => { if (!condition) throw Error(`expected ${message}`) }
  for (const { ops } of transactions) for (const [i, { action, name, value, expand }] of ops.entries()) {
    expect((action === "markEnd") === (ops[i - 1]?.action === "markBegin"), "the end of each mark after its begin")
    if (action === "markBegin") {
      expect(i + 1 < ops.length, "the end of each mark after its begin")
      expect(typeof name === "string" && name && name.isWellFormed(), "a mark name")
      const [[tag, content] = [], ...others] = Object.entries(value ?? {})
      expect(!others.length && (tag === "null" && content === null || tag === "bool" && typeof content === "boolean" ||
        tag === "str" && typeof content === "string" && content.isWellFormed()), "null, a boolean or a string")
    }
    if (action === "markEnd") expect(name === undefined && value === undefined, "an end without a name or value")
    if (action === "markBegin" || action === "markEnd") expect(typeof expand === "boolean", "an expand flag")
  }
}

// Both ends of a mark are insertions with rows in the order of the text, and
// nothing ends either. An unmark is a mark with the value null, a row like any
// other: its name alone tells its begin from an end. Only marks have names or
// flags, and a column with neither is left out. The flag belongs to one end, on
// whichever side of the text it lies. What the text shows needs no check here,
// since it follows from the rows.
function verifyMarkRows(get, actors, transactions, profile) {
  checkPairs(transactions)
  for (const [i, { id, name = null, expand = false }] of verifyTextRows(get, actors, transactions, profile).entries()) {
    if ((get(0xa5)[i] ?? null) !== name) invalid(`wrong mark name for ${id}`)
    if ((get(0x94)[i] ?? false) !== expand) invalid(`wrong expansion for ${id}`)
  }
}

// Plain or compressed columns, with the result of verifyTextDocument. A history
// without marks is checked just as it is there.
export function verifyMarkDocument(hex, transactions) {
  return verifyDocument(hex, transactions, "mark", { ...textOptions, rows: verifyMarkRows })
}
