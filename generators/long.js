// Random schedules with hundreds of edits to one long text and list, whose results this file predicts.
// Short documents fit in one block of Automerge's index and one run of a column. These do not.

import { CHOICE, Sequence } from "./cursors.js"

export const LONG_PROFILES = ["long"]

// A sequence that edits many elements at once. It does not track what each writer saw, which would
// take too long here, so it cannot tell whether an order was Automerge's choice.
class LongSequence extends Sequence {
  clone() {
    return new LongSequence(new Map([...this.elements].map(([id, e]) => [id, { ...e }])))
  }
  // Each new element follows the one before it.
  insertAll(index, values, r) {
    let after = index ? this.visible()[index - 1].id : null
    for (const value of values) {
      const counter = ++r.max
      const id = counter + "@" + r.actor
      this.elements.set(id, { id, counter, actor: r.actor, after, value, deleted: false })
      after = id
    }
  }
  deleteAll(index, count, r) {
    for (const e of this.visible().slice(index, index + count)) e.deleted = true
    r.max += count
  }
}

const GLYPHS = ["x", "y", " ", "é", "→", "🍉"]

export function generateLong(pick) {
  const steps = []
  const replicas = []
  const checkpoints = []
  let names = 0
  // Whether two replicas have edited at the same time, so that some order may be a choice.
  let concurrent = false
  const name = (kind) => kind + ++names
  const add = (op, doc, fields) => steps.push({ op, doc, ...fields })
  const upTo = (n) => pick(Array.from({ length: n + 1 }, (_, i) => i))

  function typed() {
    const length = pick([1, 1, 2, 5, 30, 200])
    // One repeated character is a single run. Mixed ones are not.
    const same = pick(GLYPHS)
    return pick([true, false]) ? Array(length).fill(same) : Array.from({ length }, () => pick(GLYPHS))
  }
  function mutate(r, near) {
    const action = pick(["type", "type", "type", "erase", "insert", "insert", "remove", "put"])
    // Edits gather in one place, as when someone writes, or land anywhere.
    const place = (length) => (pick([true, true, false]) ? Math.min(near, length) : upTo(length))
    if (action === "type") {
      const chars = typed()
      const index = place(r.textLength)
      r.text.insertAll(index, chars, r)
      r.textLength += chars.length
      return [["splice", ["line"], index, 0, chars.join("")]]
    }
    if (action === "erase" && r.textLength) {
      const index = Math.min(place(r.textLength), r.textLength - 1)
      const count = Math.min(pick([1, 2, 10, 300]), r.textLength - index)
      r.text.deleteAll(index, count, r)
      r.textLength -= count
      return [["splice", ["line"], index, count, ""]]
    }
    if (action === "insert") {
      const index = place(r.listLength)
      const values = Array.from({ length: pick([1, 3, 40]) }, () => pick([{ str: "v" }, { str: "v" + ++names }, { int: String(pick([1, 200, 70000])) }, { null: null }]))
      r.list.insertAll(index, values, r)
      r.listLength += values.length
      return values.map((value, i) => ["insert", ["items", index + i], value])
    }
    if (action === "remove" && r.listLength) {
      const index = Math.min(place(r.listLength), r.listLength - 1)
      const count = Math.min(pick([1, 2, 30]), r.listLength - index)
      r.list.deleteAll(index, count, r)
      r.listLength -= count
      return Array.from({ length: count }, () => ["del", ["items", index]])
    }
    const key = r.id + pick([...Array(100).keys()])
    const value = { str: "n" + ++names }
    r.max++
    r.map = new Map(r.map).set(key, value)
    return [["put", [key], value]]
  }
  function write(r) {
    const near = upTo(Math.max(r.textLength, r.listLength))
    for (let n = pick([5, 10, 20]); n > 0; n--) {
      r.changes.add(steps.length)
      add("edit", r.doc, { do: Array.from({ length: pick([1, 1, 3]) }, () => mutate(r, near)).flat() })
    }
  }
  const stateOf = (r) => ({
    ...Object.fromEntries(r.map),
    line: { text: r.text.text() },
    items: { list: r.list.visible().map((e) => e.value) },
  })
  function check(r, same) {
    const as = name("check")
    const expect = { state: stateOf(r), changeCount: r.changes.size }
    add("check", r.doc, { as, expect, ...(same && { same }), ...(concurrent && CHOICE) })
    checkpoints.push({ as, docs: new Set([r.doc]) })
    return as
  }
  // Finding everything that an old version was built on is hard in a long history. A diff has to do that.
  // A check of an old version may not, because adapters can copy the document as it was. In Swift 0.7.2
  // that sometimes meets automerge/automerge#1327, which past-after-merge covers. Checkpoints are in the
  // order in which they were made, and diffs only go forward, because of the bug in patch-restored-text.
  function lookBack(r) {
    const known = checkpoints.filter((c) => c.docs.has(r.doc)).map((c) => c.as)
    if (known.length < 2) return
    const from = pick([...known.keys()].slice(1)) - 1
    add("diff", r.doc, { before: known[from], after: pick(known.slice(from + 1)), as: name("diff") })
  }
  function follow(from, doc) {
    for (const c of checkpoints) if (c.docs.has(from)) c.docs.add(doc)
  }
  function merge(r, from) {
    if (!r.changes.isSubsetOf(from.changes) && !from.changes.isSubsetOf(r.changes)) concurrent = true
    if (r.side === from.side) add("merge", r.doc, { from: from.doc })
    else {
      // Send everything, or only what is new since a state that both have.
      const shared = checkpoints.filter((c) => c.docs.has(r.doc) && c.docs.has(from.doc))
      const since = pick([true, false]) && pick(shared)
      const as = name("changes")
      add("changes", from.doc, { as, ...(since && { since: since.as }) })
      add("apply", r.doc, { data: as })
    }
    r.text.merge(from.text)
    r.list.merge(from.list)
    r.textLength = r.text.visible().length
    r.listLength = r.list.visible().length
    // Each writer has its own keys, so the later value of a key is the one with the higher number.
    const later = (x, y) => (Number(x?.str.slice(1) ?? 0) > Number(y.str.slice(1)) ? x : y)
    r.map = new Map([...r.map, ...[...from.map].map(([key, value]) => [key, later(r.map.get(key), value)])])
    r.max = Math.max(r.max, from.max)
    r.changes = r.changes.union(from.changes)
    follow(from.doc, r.doc)
  }
  function reopen(r) {
    const same = check(r)
    const data = name("saved")
    add("save", r.doc, { as: data })
    const doc = r.id + ++names
    const actor = (0xd000 + names).toString(16).padStart(6, "0")
    add("load", doc, { actor, data, ...(r.side && { side: r.side }) })
    follow(r.doc, doc)
    Object.assign(r, { doc, actor })
    check(r, same)
  }

  const first = { id: "a", doc: "a", actor: "aa", max: 2, text: new LongSequence(), list: new LongSequence(), textLength: 0, listLength: 0, map: new Map(), changes: new Set() }
  add("create", "a", { actor: "aa" })
  first.changes.add(steps.length)
  add("edit", "a", { do: [["put", ["line"], { text: "" }], ["put", ["items"], { list: [] }]] })
  write(first)
  check(first)
  add("save", "a", { as: "start" })
  replicas.push(first)
  for (const [id, actor, side] of [["b", "bb", "reader"], ["c", "cc"]]) {
    add("load", id, { actor, data: "start", ...(side && { side }) })
    follow("a", id)
    replicas.push({ ...first, id, doc: id, actor, side, text: first.text.clone(), list: first.list.clone(), changes: new Set(first.changes) })
  }
  for (let round = pick([4, 6]); round > 0; round--) {
    for (const r of replicas) if (pick([true, true, false])) write(r)
    const r = pick(replicas)
    merge(r, pick(replicas.filter((x) => x !== r)))
    check(r)
    lookBack(r)
    if (pick([true, false])) reopen(pick(replicas))
  }
  const [a, b, c] = replicas
  for (const [r, from] of [[a, b], [a, c], [c, b], [c, a], [b, a]]) merge(r, from)
  const end = check(a)
  check(b, end)
  check(c, end)
  for (const r of replicas) reopen(r)
  for (const _ of [1, 2, 3]) for (const r of replicas) lookBack(r)
  return { category: "interop", steps }
}
