// One root list of null and Boolean items, one operation per change. Branch by
// editing an earlier history; join by including each transaction once, in any
// dependency-first order.
import { createHash } from "node:crypto"
import { encode, increase, intent as register, isCounter } from "./counter-model.js"
import { changeBody, changeHash, chunk } from "./format.js"

const head = "_head"
const id = tx => `${tx.start}@${tx.actor}`
// Lowercase hex sorts in byte order, including actors with a shared prefix.
const compare = (a, b) => a.start - b.start || (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0)
const escape = key => key.replaceAll("~", "~0").replaceAll("/", "~1")

function project(history) {
  // A slot is named by its insertion for good. Its candidates are the
  // surviving assignments, each with its current value, and an empty slot still
  // anchors other insertions.
  const slots = [], tips = new Set(), sequences = new Map(), starts = new Map()
  const graph = {}, actors = {}
  let list, maxOp = 0
  const find = elem => {
    const at = slots.findIndex(slot => id(slot.insertion) === elem)
    if (at < 0) throw Error("expected an element inserted earlier")
    return at
  }
  for (const tx of history) {
    const { actor, hash, deps, start } = tx
    if (tx.seq !== (sequences.get(actor) ?? 0) + 1 || deps.some(dep => !starts.has(dep))) {
      throw Error("expected unique changes in dependency order without actor forks")
    }
    // The scan below is only sound if every ID exceeds those its author saw.
    if (deps.some(dep => starts.get(dep) >= start)) throw Error("expected a start above every dependency")
    sequences.set(actor, tx.seq)
    starts.set(hash, start)
    maxOp = Math.max(maxOp, start)
    graph[hash] = deps
    actors[hash] = actor
    tips.add(hash)
    for (const dep of deps) tips.delete(dep)
    if (tx.action === "makeList") {
      if (list) throw Error("expected a single list")
      list = tx
      continue
    }
    if (!list || tx.object !== id(list)) throw Error("expected an operation on the list")
    if (tx.action === "insert") {
      // Start after the anchor and pass every slot with a larger ID. Larger
      // siblings bring their descendants; the first smaller slot ends the scan.
      let at = tx.elem === head ? 0 : find(tx.elem) + 1
      while (at < slots.length && compare(slots[at].insertion, tx) > 0) at++
      slots.splice(at, 0, { insertion: tx, candidates: [tx] })
    } else {
      const slot = slots[find(tx.elem)]
      // An increment adds to each counter it names. Anything else named goes.
      slot.candidates = slot.candidates.flatMap(c => {
        if (!tx.pred.includes(id(c))) return [c]
        return tx.action === "inc" && isCounter(c.value) ? [{ ...c, value: increase(c.value, tx.delta) }] : []
      })
      if (tx.action === "put") slot.candidates = [...slot.candidates, tx].sort(compare)
    }
  }
  const visible = slots.filter(slot => slot.candidates.length)
  return { list, visible, sequences, maxOp, heads: [...tips].sort(), graph, actors }
}

export function listCut(history) {
  const { list, visible, heads, graph, actors } = project(history)
  const objects = {}, conflicts = {}
  const state = list ? { [list.key]: { list: visible.map(slot => slot.candidates.at(-1).value) } } : {}
  if (list) {
    const pointer = `/${escape(list.key)}`
    objects[pointer] = id(list)
    for (const [i, { candidates }] of visible.entries()) {
      if (candidates.length > 1) {
        conflicts[`${pointer}/${i}`] = Object.fromEntries(candidates.map(tx => [id(tx), tx.value]))
      }
    }
  }
  return { observation: { state, objects, conflicts, heads, graph, actors }, batch: history.map(tx => tx.bytes) }
}

const single = value => value && typeof value === "object" && Object.keys(value).length === 1
const scalar = value => single(value) && (value.null === null || typeof value.bool === "boolean")

// Only null and Boolean values, and so no increments.
const plain = ([action, , value]) => action === "del" || (["insert", "put"].includes(action) && scalar(value))

function intent({ list, visible }, edit, supports) {
  const [action, path, value] = edit
  if (!Array.isArray(path) || typeof path[0] !== "string" || !path[0] || !path[0].isWellFormed()) {
    throw Error("expected a root key")
  }
  const [key, index] = path
  if (path.length === 1) {
    if (list || action !== "put" || edit.length !== 3 || !single(value) ||
        !Array.isArray(value.list) || value.list.length) throw Error("expected to create one empty list")
    return { action: "makeList", object: "_root", key, targets: [] }
  }
  if (path.length !== 2 || key !== list?.key) throw Error("expected an item of the list")
  const limit = visible.length + (action === "insert" ? 1 : 0)
  if (!Number.isInteger(index) || index < 0 || index >= limit) throw Error("expected an index within the list")
  if (!supports(edit)) throw Error("expected an edit within the profile")
  const object = id(list)
  // An insertion follows the nearest slot its author can see, not a deleted one.
  if (action === "insert") {
    if (edit.length !== 3) throw Error("expected one value to insert")
    return { action, object, anchor: visible[index - 1]?.insertion, value: { ...value }, targets: [] }
  }
  // Each item is a register of its own, with the same repeat-put behavior.
  const { insertion, candidates } = visible[index]
  const { action: taken, ...change } = register(edit, candidates)
  return { action: taken, object, anchor: insertion, ...change }
}

// Edit the author's current view. A start override leaves a gap in operation
// counters, never in the actor's sequence.
export function listEdit(history, actor, edit, startOverride = undefined) {
  return editWithin(plain, history, actor, edit, startOverride)
}

// The same for a caller that accepts other scalar values or increments.
export function editWithin(supports, history, actor, edit, startOverride) {
  if (typeof actor !== "string" || !/^(?:[0-9a-f]{2})+$/.test(actor)) throw Error("expected actor hex")
  const view = project(history)
  const { list, sequences, maxOp, heads: deps } = view
  const start = startOverride ?? maxOp + 1
  if (!Number.isSafeInteger(start) || start <= maxOp) throw Error("expected a start above every known operation")
  const { targets, anchor, ...operation } = intent(view, edit, supports)
  if (operation.action === "del" && !targets.length) return [...history]

  // The list, the element and the predecessors all use the change's actor table.
  const create = operation.action === "makeList", insert = operation.action === "insert"
  const named = [...(create ? [] : [list]), ...(anchor ? [anchor] : []), ...targets]
  const others = [...new Set(named.map(tx => tx.actor))].filter(a => a !== actor).sort()
  const table = [actor, ...others]
  const ref = tx => [table.indexOf(tx.actor), tx.start]
  const row = {
    ...(create ? { action: 2, meta: 0 } : encode(operation)),
    insert, links: targets.map(ref),
    // The head is counter zero without an actor, not a missing element.
    ...(create ? { key: operation.key } : { obj: ref(list), elem: anchor ? ref(anchor) : [null, 0] }),
  }
  const seq = (sequences.get(actor) ?? 0) + 1
  const body = changeBody([row], { actor, seq, start, deps, others })
  const hash = changeHash(body), bytes = chunk(1, body).toString("hex")
  const elem = create ? {} : { elem: anchor ? id(anchor) : head }
  return [...history, { actor, seq, start, ...operation, ...elem, pred: targets.map(id), deps, hash, bytes }]
}

// From the base alone, bb authors left and rightActor right. After the join bb
// makes the next edit, rightActor the last and a fresh bc the final one, in sequence. Each
// index refers to its author's view at that point.
export function listVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit seed")
  const label = createHash("sha256").update(`lists-v1:${seed}`).digest("hex").slice(0, 8)
  const n = { null: null }, t = { bool: true }, f = { bool: false }
  const at = (key = "a/~") => ({
    ins: (i, v) => ["insert", [key, i], v], put: (i, v) => ["put", [key, i], v], del: i => ["del", [key, i]],
    base: (edits, starts = []) => [["put", [key], { list: [] }], ...edits]
      .reduce((h, edit, i) => listEdit(h, "aa", edit, starts[i]), []),
  })
  const { ins, put, del, base } = at()
  const items = (...values) => base(values.map((v, i) => ins(i, v)))
  // The BOM must survive as part of the key. The element counter 64 takes a
  // second byte when written signed, unlike the list counter 63 beside it.
  const s = at(`\ufeff/~${label}`)
  const seeded = s.base([s.ins(0, t), s.put(0, f)], [63])
  return [
    ["empty-middle", items(), [ins(0, f), ins(0, t)], [ins(0, n)], put(1, t), del(2), ins(1, f)],
    // 10@bb comes before 9@bb00: numeric order, not text or actor order.
    ["counter-first", base([ins(0, n)], [1, 8]), [put(0, f), ins(1, t)], [ins(1, n)], put(2, t), del(1), ins(1, f)],
    ["dead-sibling", items(n), [ins(1, f)], [ins(1, n), ins(2, t), del(1)], put(1, f), ins(2, n), del(3)],
    ["late-tombstones", items(n, n, n), [del(1), del(1)], [ins(2, t), ins(4, f), put(1, f)], put(2, n), ins(2, t), del(4)],
    ["put-delete", items(n, n), [ins(1, t), del(2)], [put(1, f)], put(2, n), ins(3, f), del(2)],
    // The conflict moves to index 1 before a repeat put removes just the loser.
    ["different-puts", items(n), [put(0, t)], [put(0, f)], ins(0, t), put(1, f), del(1)],
    ["equal-puts", items(n, n), [put(1, t)], [put(1, t)], del(1), ins(1, f), put(1, n)],
    // The first edit is a no-op. Deleting twice must not take a neighbor.
    ["both-delete", items(n, f, t), [put(0, n), del(1)], [del(1)], ins(1, t), del(2), put(1, f)],
    // The first slot is hidden, so the conflict is at index zero. The
    // shorter actor bb wins over 0100. A novel put must supersede both IDs.
    ["shifted-replace", items(n, n), [put(1, t), del(0)], [put(1, f)], put(0, n), ins(1, t), del(0), "0100"],
    // Equal values hide the sibling order until the next put names one.
    [`seeded-${seed}`, seeded, [s.ins(1, f)], [s.ins(1, f)], s.put(1, t), s.ins(1, n), s.del(2)],
  ].map(([id, base, left, right, next, last, fresh, rightActor = "bb00"]) => ({ id, base, left, right, next, last, fresh, rightActor }))
}
