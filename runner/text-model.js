// One unmarked root text, edited by one scalar splice per change. Branch by
// editing an earlier history; join by including each transaction once, in any
// dependency-first order.
import { changeBody, changeHash, chunk } from "./format.js"

// The exports other than textCut and textEdit are for mark-model.js and
// text-group-model.js.
export const head = "_head"
// Experiment limits, not rules of the format. Every operation counts, even one
// whose scalar is deleted again. Counters start at one and have gaps only where
// a vector asks for one, so nothing here bounds them separately.
const limits = { changes: 64, operations: 512, actors: 16, actorBytes: 32, keyBytes: 256 }
// Lowercase hex sorts in byte order, including actors with a shared prefix.
export const compare = (a, b) => a.counter - b.counter || (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0)
// Names and keys of Unicode scalars, compared without normalization.
export const exact = name => typeof name === "string" && name.isWellFormed() && Buffer.byteLength(name) <= limits.keyBytes
const last = tx => tx.start + tx.ops.length - 1
const escape = key => key.replaceAll("~", "~0").replaceAll("/", "~1")

function bounded(history) {
  for (const [name, size] of [
    ["changes", history.length],
    ["operations", history.reduce((n, tx) => n + tx.ops.length, 0)],
    ["actors", new Set(history.map(tx => tx.actor)).size],
  ]) if (size > limits[name]) throw Error(`expected at most ${limits[name]} ${name}`)
  return history
}

// Check each change against those before it, then apply its operations in order.
export function replay(history, apply) {
  const tips = new Set(), sequences = new Map(), ends = new Map()
  const graph = {}, actors = {}
  let maxOp = 0
  for (const tx of bounded(history)) {
    const { actor, hash, deps, start } = tx
    if (tx.seq !== (sequences.get(actor) ?? 0) + 1 || deps.some(dep => !ends.has(dep))) {
      throw Error("expected unique changes in dependency order without actor forks")
    }
    // The scan in place is only sound if every ID exceeds those its author saw,
    // including the last operation of each dependency.
    if (deps.some(dep => ends.get(dep) >= start)) throw Error("expected a start above every dependency")
    sequences.set(actor, tx.seq)
    ends.set(hash, last(tx))
    maxOp = Math.max(maxOp, last(tx))
    graph[hash] = [...deps]
    actors[hash] = actor
    tips.add(hash)
    for (const dep of deps) tips.delete(dep)
    tx.ops.forEach((op, i) => apply(op, actor, start + i))
  }
  return { sequences, maxOp, heads: [...tips].sort(), graph, actors }
}

// Start after the anchor and pass every slot with a larger ID. Larger siblings
// bring their descendants; the first smaller slot ends the scan.
export function place(slots, slot, anchor) {
  let at = anchor + 1
  while (at < slots.length && compare(slots[at], slot) > 0) at++
  slots.splice(at, 0, slot)
}

export function project(history) {
  // A slot is named by its insertion for good. A deleted slot keeps its place
  // and still anchors other insertions.
  const slots = []
  let text
  const find = elem => {
    const at = slots.findIndex(slot => slot.id === elem)
    if (at < 0) throw Error("expected an element inserted earlier")
    return at
  }
  function apply(op, actor, counter) {
    if (op.action === "makeText") {
      if (text) throw Error("expected a single text")
      text = op
      return
    }
    if (op.object !== text?.id) throw Error("expected an operation on the text")
    if (op.action === "del") {
      slots[find(op.elem)].deleted = true
      return
    }
    const slot = { id: op.id, actor, counter, scalar: op.value.str, deleted: false }
    place(slots, slot, op.elem === head ? -1 : find(op.elem))
  }
  const past = replay(history, apply)
  return { text, visible: slots.filter(slot => !slot.deleted), ...past }
}

export function cut(history, { text, visible, heads, graph, actors }) {
  const state = text ? { [text.key]: { text: visible.map(slot => slot.scalar).join("") } } : {}
  const objects = text ? { ["/" + escape(text.key)]: text.id } : {}
  return { batch: history.map(tx => tx.bytes), observation: { state, objects, conflicts: {}, heads, graph, actors } }
}
export const textCut = history => cut(history, project(history))

// What one edit names in the author's view: the slot before the gap and the
// slots to delete. New operations have no IDs yet.
export function intent({ text, visible }, edit) {
  const [action, path, ...rest] = edit
  const [key] = Array.isArray(path) && path.length === 1 ? path : []
  if (!key || !exact(key)) throw Error("expected a root key")
  if (action === "put") {
    const [value] = rest
    if (text || rest.length !== 1 || !value || Object.keys(value).length !== 1 ||
        typeof value.text !== "string" || !value.text.isWellFormed()) throw Error("expected to create one text")
    return { create: key, anchor: head, scalars: [...value.text], targets: [] }
  }
  const [index, count, insert] = rest
  if (action !== "splice" || rest.length !== 3 || key !== text?.key) throw Error("expected a splice of the text")
  if (typeof insert !== "string" || !insert.isWellFormed()) throw Error("expected Unicode scalars to insert")
  if (![index, count].every(n => Number.isInteger(n) && n >= 0) || index + count > visible.length) {
    throw Error("expected a range within the text")
  }
  // Both the gap and the targets come from the text before the splice. The
  // gap follows the nearest scalar its author can see, not a deleted one.
  return {
    anchor: visible[index - 1]?.id ?? head,
    scalars: [...insert],
    targets: visible.slice(index, index + count).map(slot => slot.id),
  }
}

// Number the rows: creation, then each insertion after the one before it, then
// the deletions from left to right.
export function operations(text, { create, anchor, scalars, targets }, actor, start) {
  const ops = []
  const add = op => {
    const id = `${start + ops.length}@${actor}`
    ops.push({ id, ...op })
    return id
  }
  const object = create === undefined ? text.id : add({ action: "makeText", object: "_root", key: create, pred: [] })
  let elem = anchor
  for (const scalar of scalars) elem = add({ action: "insert", object, elem, value: { str: scalar }, pred: [] })
  for (const target of targets) add({ action: "del", object, elem: target, pred: [target] })
  return ops
}

// The columns that say what an operation on the text does.
export function textRow(op) {
  if (op.action === "del") return { action: 3, meta: 0 }
  const bytes = Buffer.from(op.value.str)
  return { insert: true, action: 1, meta: bytes.length * 16 + 6, value: bytes.toString("hex") }
}

function encode(ops, { actor, seq, start, deps }, describe) {
  const named = ops.flatMap(op => [op.object, op.elem, ...op.pred]).filter(id => id?.includes("@"))
  const others = [...new Set(named.map(id => id.split("@")[1]))].filter(a => a !== actor).sort()
  const table = [actor, ...others]
  const ref = id => {
    const [counter, by] = id.split("@")
    return [table.indexOf(by), Number(counter)]
  }
  const rows = ops.map(op => {
    if (op.action === "makeText") return { key: op.key, action: 4, meta: 0 }
    // The head is counter zero without an actor, not a missing element.
    return { obj: ref(op.object), elem: op.elem === head ? [null, 0] : ref(op.elem), links: op.pred.map(ref), ...describe(op) }
  })
  return changeBody(rows, { actor, seq, start, deps, others })
}

function freeze(value) {
  if (value && typeof value === "object") Object.values(value).forEach(freeze)
  return Object.freeze(value)
}

// Edit the author's current view. Each edit that has any effect is one change,
// even if the text reads the same afterwards. A start override leaves a gap in
// operation counters, for generated input only.
export function author(history, actor, view, write, describe, startOverride) {
  if (typeof actor !== "string" || !/^(?:[0-9a-f]{2})+$/.test(actor) || actor.length > 2 * limits.actorBytes) {
    throw Error("expected actor hex")
  }
  const past = view(history)
  const start = startOverride ?? past.maxOp + 1
  if (!Number.isSafeInteger(start) || start <= past.maxOp) throw Error("expected a start above every known operation")
  const seq = (past.sequences.get(actor) ?? 0) + 1, deps = past.heads
  const ops = write(past, start)
  if (!ops.length) return history
  const body = encode(ops, { actor, seq, start, deps }, describe)
  const tx = { actor, seq, start, ops, deps, hash: changeHash(body), bytes: chunk(1, body).toString("hex") }
  return Object.freeze(bounded([...history, freeze(tx)]))
}

export function textEdit(history, actor, edit) {
  return author(history, actor, project, (view, start) => operations(view.text, intent(view, edit), actor, start), textRow)
}
