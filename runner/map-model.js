// One operation per change. Branch by editing an earlier history; join by
// including each transaction once, in any dependency-first order.
import { changeBody, changeHash, chunk } from "./format.js"

const root = "_root"
const id = tx => `${tx.start}@${tx.actor}`
const compare = (a, b) => a.start - b.start || (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0)
const escape = key => key.replaceAll("~", "~0").replaceAll("/", "~1")

function project(history) {
  const live = new Map(), tips = new Set(), sequences = new Map()
  const graph = {}, actors = {}
  let maxOp = 0
  for (const tx of history) {
    const { actor, hash, deps } = tx
    if (tx.seq !== (sequences.get(actor) ?? 0) + 1 || deps.some(dep => !graph[dep])) {
      throw Error("expected unique changes in dependency order without actor forks")
    }
    sequences.set(actor, tx.seq)
    maxOp = Math.max(maxOp, tx.start)
    graph[hash] = deps
    actors[hash] = actor
    tips.add(hash)
    for (const dep of deps) tips.delete(dep)
    // Replacing a parent does not remove assignments made on its children.
    for (const pred of tx.pred) live.delete(pred)
    if (tx.action !== "del") live.set(id(tx), tx)
  }
  const registers = new Map()
  for (const [object, ops] of Map.groupBy(live.values(), tx => tx.object)) {
    registers.set(object, Map.groupBy(ops.sort(compare), tx => tx.key))
  }
  return { registers, sequences, maxOp, heads: [...tips].sort(), graph, actors }
}

export function mapCut(history) {
  const { registers, heads, graph, actors } = project(history)
  const objects = {}, conflicts = {}
  // A losing map contributes its current contents to its parent's conflict,
  // but only winning paths can own pointers in objects and conflicts.
  function contents(object, path) {
    const entries = []
    for (const [key, candidates] of registers.get(object) ?? []) {
      const pointer = path === null ? null : `${path}/${escape(key)}`
      const winner = candidates.at(-1)
      const values = candidates.map(tx => {
        if (tx.action !== "makeMap") return [id(tx), tx.value]
        const visible = pointer !== null && tx === winner
        if (visible) objects[pointer] = id(tx)
        return [id(tx), { map: contents(id(tx), visible ? pointer : null) }]
      })
      entries.push([key, values.at(-1)[1]])
      if (pointer !== null && values.length > 1) conflicts[pointer] = Object.fromEntries(values)
    }
    return Object.fromEntries(entries)
  }
  const state = contents(root, "")
  return { observation: { state, objects, conflicts, heads, graph, actors }, batch: history.map(tx => tx.bytes) }
}

function intent(edit, candidates) {
  const [action, path, value] = edit
  if (action === "del" && edit.length === 2 && candidates.length) return { action, targets: candidates }
  if (action !== "put" || edit.length !== 3 || !value || Object.keys(value).length !== 1) {
    throw Error("expected a put or delete of a present key")
  }
  if (path.length === 1 && value.map && typeof value.map === "object" &&
      !Array.isArray(value.map) && !Object.keys(value.map).length) return { action: "makeMap", targets: candidates }
  if (!(value.null === null || typeof value.bool === "boolean")) {
    throw Error("expected tagged null, boolean or empty map at a root key")
  }
  // Pinned scalar repeat-put behavior: keep the winner, delete only losers.
  const winner = candidates.at(-1)
  if (winner?.action === "put" && winner.value.bool === value.bool) {
    return { action: "del", targets: candidates.slice(0, -1) }
  }
  return { action, value, targets: candidates }
}

export function mapEdit(history, actor, edit) {
  const path = edit[1]
  if (typeof actor !== "string" || !/^(?:[0-9a-f]{2})+$/.test(actor)) throw Error("expected actor hex")
  if (!Array.isArray(path) || ![1, 2].includes(path.length) ||
      !path.every(k => typeof k === "string" && k && k.isWellFormed())) throw Error("expected map path")
  const { registers, sequences, maxOp, heads: deps } = project(history)
  const parent = path.length === 2 ? registers.get(root)?.get(path[0])?.at(-1) : null
  if (path.length === 2 && parent?.action !== "makeMap") throw Error("expected a visible map")
  const object = parent ? id(parent) : root
  const key = path.at(-1)
  const candidates = registers.get(object)?.get(key) ?? []
  const { targets, ...operation } = intent(edit, candidates)
  if (operation.action === "del" && !targets.length) return [...history]

  // Both the object and the predecessors reference the change's actor table.
  const refs = new Set(targets.map(tx => tx.actor))
  if (parent) refs.add(parent.actor)
  refs.delete(actor)
  const others = [...refs].sort(), table = [actor, ...others]
  const ref = tx => [table.indexOf(tx.actor), tx.start]
  const action = { makeMap: 0, put: 1, del: 3 }[operation.action]
  const meta = [null, false, true].indexOf(operation.value?.bool ?? null)
  const row = { obj: parent ? ref(parent) : null, key, action, meta, links: targets.map(ref) }
  const seq = (sequences.get(actor) ?? 0) + 1, start = maxOp + 1
  const body = changeBody([row], { actor, seq, start, deps, others })
  const hash = changeHash(body), bytes = chunk(1, body).toString("hex")
  return [...history, { actor, seq, start, object, key, ...operation, pred: targets.map(id), deps, hash, bytes }]
}
