// Random conflicts between plain values and counters, whose results this file predicts by itself.
// Several replicas set the same map key or list item at once. Later edits then build on the conflict.

import { CHOICE, Sequence } from "./cursors.js"

export const CONFLICT_PROFILES = ["conflicts"]

// Every value that was set and not yet replaced is a candidate. The latest operation wins.
// An increment applies to every counter that its writer saw, and replaces the plain values.
// Which candidate wins, and what an increment does to several, are Automerge's choices.
export class Candidates {
  constructor(ops = new Map()) {
    this.ops = ops
  }
  clone() {
    return new Candidates(new Map([...this.ops].map(([id, op]) => [id, { ...op, added: new Map(op.added) }])))
  }
  merge(other) {
    for (const [id, op] of other.clone().ops) {
      const mine = this.ops.get(id)
      if (!mine) this.ops.set(id, op)
      else {
        mine.replaced ||= op.replaced
        mine.shared ||= op.shared
        for (const [inc, by] of op.added) mine.added.set(inc, by)
      }
    }
  }
  // The candidates of a map key or list item, with the winner last.
  at(slot) {
    return [...this.ops.values()]
      .filter((op) => op.slot === slot && !op.replaced)
      .sort((x, y) => x.counter - y.counter || (x.actor < y.actor ? -1 : 1))
  }
  set(slot, value, counter, actor) {
    this.remove(slot)
    const id = counter + "@" + actor
    this.ops.set(id, { id, slot, counter, actor, value, replaced: false, added: new Map() })
  }
  isChoice(slot) {
    const found = this.at(slot)
    return found.length > 1 || found.some((op) => op.shared)
  }
  remove(slot) {
    for (const op of this.at(slot)) op.replaced = true
  }
  increment(slot, by, counter, actor) {
    const found = this.at(slot)
    for (const op of found) {
      op.shared ||= found.length > 1
      if (op.value.counter) op.added.set(counter + "@" + actor, by)
      else op.replaced = true
    }
  }
}
export function valueOf({ value, added }) {
  if (!value.counter) return value
  return { counter: String([...added.values()].reduce((sum, by) => sum + by, Number(value.counter))) }
}

const KEYS = ["k0", "k1"]

export function generateConflicts(pick) {
  const steps = []
  const replicas = []
  const checkpoints = []
  let names = 0
  const name = (kind) => kind + ++names
  const add = (op, doc, fields) => steps.push({ op, doc, ...fields })

  // The items that have a value, in order. An item that was deleted and set at the same time stays.
  const items = (r) => r.order.all().filter((e) => r.values.at(e.id).length)
  const has = (r, slot) => r.values.at(slot).length > 0
  function pathTo(r, slot) {
    if (KEYS.includes(slot)) return [slot]
    r.order.reach(items(r))
    return ["l", items(r).findIndex((e) => e.id === slot)]
  }

  // Counting rounds mix counters that can be incremented together with a few plain values.
  function randomValue(counting) {
    const kind = pick(["counter", "counter", counting ? "counter" : "map", "str", "int", "bool"])
    if (kind === "counter") return { counter: counting ? "0" : pick(["0", "5"]) }
    if (kind === "int") return { int: String(pick([1, 2, 42])) }
    if (kind === "bool") return { bool: pick([true, false]) }
    const str = { str: "v" + ++names }
    return kind === "map" ? { map: { in: str } } : str
  }
  // An object starts empty and gets its content with a second operation.
  function write(r, action, path, slot, value) {
    r.values.set(slot, value, ++r.max, r.actor)
    if (!value.map) return [[action, path, value]]
    r.max++
    return [[action, path, { map: {} }], ["put", [...path, "in"], value.map.in]]
  }
  function put(r, slot, counting) {
    // Setting the value that is already there does nothing, so choose another.
    const winner = r.values.at(slot).at(-1)
    const old = winner && [winner.value, valueOf(winner)].map((v) => JSON.stringify(v))
    let value = randomValue(counting)
    while (old?.includes(JSON.stringify(value))) value = randomValue()
    return write(r, "put", pathTo(r, slot), slot, value)
  }
  function insert(r, index, value) {
    const id = r.max + 1 + "@" + r.actor
    r.order.add(index, items(r), { value: null, counter: r.max + 1, actor: r.actor })
    return write(r, "insert", ["l", index], id, value)
  }
  function remove(r, slot) {
    const path = pathTo(r, slot)
    r.values.remove(slot)
    r.max++
    return [["del", path]]
  }
  function increment(r, slot) {
    const by = pick([1, 2, -1])
    const path = pathTo(r, slot)
    r.values.increment(slot, by, ++r.max, r.actor)
    return [["inc", path, String(by)]]
  }
  function canIncrement(r, slot) {
    const found = r.values.at(slot)
    if (!found.at(-1)?.value.counter) return false
    const counters = found.filter((op) => op.value.counter)
    // JavaScript shows the wrong counter after this, automerge/automerge#1829. The
    // counter-candidates and list-counter-conflict scenarios cover it.
    if (new Set(counters.map((op) => valueOf(op).counter)).size > 1) return false
    // Automerge counts the item twice after this, automerge/automerge#1847. The
    // list-increment-conflict scenario covers it.
    return !found.slice(found.indexOf(counters[0])).some((op) => !op.value.counter)
  }
  function edit(r, mutations) {
    r.changes.add(steps.length)
    add("edit", r.doc, { do: mutations })
  }
  function randomEdit(r, slot) {
    const list = items(r)
    const action = pick(["increment", "increment", "increment", "put", "remove", "insert", "remove another"])
    if (action === "increment" && canIncrement(r, slot)) return increment(r, slot)
    if (action === "remove" && has(r, slot)) return remove(r, slot)
    // These reach the wrong item if a conflict disturbs how items are counted.
    if (action === "remove another" && list.length > 2) return remove(r, pick(list).id)
    if (action === "insert") return insert(r, pick([...list.keys(), list.length]), randomValue())
    return put(r, has(r, slot) || KEYS.includes(slot) ? slot : pick(KEYS))
  }

  function expected(r) {
    const state = {}
    const conflicts = {}
    const slots = [...KEYS.map((key) => [key, "/" + key]), ...items(r).map((e, i) => [e.id, "/l/" + i])]
    const list = []
    for (const [slot, pointer] of slots) {
      const found = r.values.at(slot)
      if (!found.length) continue
      const value = valueOf(found.at(-1))
      if (KEYS.includes(slot)) state[slot] = value
      else list.push(value)
      if (found.length > 1) conflicts[pointer] = Object.fromEntries(found.map((op) => [op.id, valueOf(op)]))
    }
    return { state: { ...state, l: { list } }, conflicts, changeCount: r.changes.size }
  }
  function check(r) {
    const as = name("check")
    const slots = [...KEYS, ...items(r).map((e) => e.id)]
    const choice = slots.some((slot) => r.values.isChoice(slot)) || r.order.isChoice(items(r))
    add("check", r.doc, { as, expect: expected(r), ...(choice && CHOICE) })
    checkpoints.push({ as, docs: new Set([r.doc]) })
    return as
  }
  function checkPast(r) {
    const known = checkpoints.filter((c) => c.docs.has(r.doc))
    if (!known.length) return
    const { as } = pick(known)
    add("check", r.doc, { at: as, same: as, as: name("past") })
  }
  function follow(from, doc) {
    for (const c of checkpoints) if (c.docs.has(from)) c.docs.add(doc)
  }
  function merge(r, from) {
    r.values.merge(from.values)
    r.order.merge(from.order)
    r.max = Math.max(r.max, from.max)
    r.changes = r.changes.union(from.changes)
    add("merge", r.doc, { from: from.doc })
    follow(from.doc, r.doc)
  }
  // A reopened document must agree with the open one. It may also take its place.
  function reopen(r, before) {
    const data = name("saved")
    const doc = name("opened")
    const actor = (0xd000 + names).toString(16)
    add("save", r.doc, { as: data })
    add("load", doc, { actor, data })
    follow(r.doc, doc)
    const as = name("check")
    add("check", doc, { as, same: before })
    checkpoints.push({ as, docs: new Set([doc]) })
    if (pick([true, false, false])) Object.assign(r, { doc, actor })
  }

  const first = { doc: "a", actor: "aa", values: new Candidates(), order: new Sequence(), max: 1, changes: new Set() }
  add("create", "a", { actor: "aa" })
  const start = [["put", ["l"], { list: [] }]]
  for (const i of [0, 1, 2, 3]) start.push(...insert(first, i, pick([true, false, false]) ? { counter: "0" } : { str: "item" + i }))
  start.push(...put(first, "k0"))
  edit(first, start)
  replicas.push(first)
  for (const [doc, actor] of [["b", "bb"], ["c", "cc"]]) {
    add("fork", doc, { actor, from: "a" })
    replicas.push({ ...first, doc, actor, values: first.values.clone(), order: first.order.clone(), changes: new Set(first.changes) })
  }

  for (let round = pick([3, 5, 7]); round > 0; round--) {
    // Everyone sets the same key or item, without having seen what the others set.
    const slot = pick([...KEYS, ...items(pick(replicas)).map((e) => e.id)])
    const counting = pick([true, true, false])
    for (const r of replicas) {
      if (!has(r, slot) && !KEYS.includes(slot)) continue
      if (counting || pick([true, true, false])) edit(r, put(r, slot, counting))
      if (!counting && canIncrement(r, slot) && pick([true, false])) edit(r, increment(r, slot))
    }
    // Some then see the others' values, and build on the conflict.
    const r = pick(replicas)
    for (const other of replicas) if (other !== r && pick([true, true, true, false])) merge(r, other)
    check(r)
    if (counting && canIncrement(r, slot)) edit(r, increment(r, slot))
    let last
    for (let n = pick([1, 2, 3]); n > 0; n--) {
      edit(r, randomEdit(r, slot))
      last = check(r)
    }
    reopen(r, last)
    checkPast(r)
    if (pick([true, false])) merge(pick(replicas.filter((x) => x !== r)), r)
  }
  // Bring everything together in two orders.
  const [a, b, c] = replicas
  for (const [r, from] of [[a, b], [a, c], [c, b], [c, a]]) merge(r, from)
  for (const r of [a, c]) {
    reopen(r, check(r))
  }
  return { category: "conflicts", steps }
}
