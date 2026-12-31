// A replica knows a dependency-closed set of changes. Creation order is one
// topological order for every such set, independent of delivery order.
import { changeBody, changeHash, chunk } from "./format.js"

const scalar = value => value?.bool ?? null
const id = tx => `${tx.start}@${tx.actor}`
// Lowercase hex sorts in byte order, including actors with a shared prefix.
const compare = (a, b) => a.start - b.start || (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0)

function project(history, known) {
  const transactions = [], batch = []
  const tips = new Set(), live = new Map()
  const graph = {}, actors = {}
  for (const { tx, bytes } of history) {
    if (!known.has(tx.hash)) continue
    transactions.push(tx)
    batch.push(bytes)
    graph[tx.hash] = tx.deps
    actors[tx.hash] = tx.actor
    tips.add(tx.hash)
    for (const parent of tx.deps) tips.delete(parent)
    // A predecessor edge removes an assignment; a dependency edge need not.
    for (const target of tx.pred) live.delete(target)
    if (tx.action === "put") live.set(id(tx), tx)
  }

  const registers = Map.groupBy(live.values(), tx => tx.key)
  const state = {}, conflicts = {}
  for (const [key, candidates] of registers) {
    candidates.sort(compare)
    state[key] = candidates.at(-1).value
    if (candidates.length > 1) {
      const pointer = "/" + key.replaceAll("~", "~0").replaceAll("/", "~1")
      conflicts[pointer] = Object.fromEntries(candidates.map(tx => [id(tx), tx.value]))
    }
  }
  const observation = { state, objects: {}, conflicts, heads: [...tips].sort(), graph, actors }
  return { registers, cut: { transactions, batch, observation } }
}

function author({ registers, cut }, actor, edit) {
  const [action, path, value] = edit
  const [key] = path
  if (!Array.isArray(path) || path.length !== 1 || typeof key !== "string" ||
      !key || !key.isWellFormed() || key in Object.prototype) {
    throw Error("expected a single root key")
  }
  const candidates = registers.get(key) ?? []
  let targets = candidates
  let operation = { action: "del" }
  if (action === "put") {
    if (edit.length !== 3 || !value || Object.keys(value).length !== 1 ||
        !(value.null === null || typeof value.bool === "boolean")) {
      throw Error("expected tagged null or boolean")
    }
    // Pinned repeat-put behavior: retain the winning ID and delete only
    // the losers, even when some of them have the same value.
    const winner = candidates.at(-1)
    if (winner && scalar(winner.value) === scalar(value)) {
      if (candidates.length === 1) return
      targets = candidates.slice(0, -1)
    } else operation = { action, value }
  } else if (action !== "del" || edit.length !== 2 || !targets.length) {
    throw Error("expected a put or a delete of a present key")
  }

  const seq = 1 + cut.transactions.filter(tx => tx.actor === actor).length
  const start = 1 + Math.max(0, ...cut.transactions.map(tx => tx.start))
  const deps = cut.observation.heads
  const others = [...new Set(targets.map(tx => tx.actor))].filter(a => a !== actor).sort()
  const table = [actor, ...others]
  const links = targets.map(tx => [table.indexOf(tx.actor), tx.start])
  const meta = [null, false, true].indexOf(scalar(operation.value))
  const row = { key, action: operation.action === "put" ? 1 : 3, meta, links }
  const body = changeBody([row], { actor, seq, start, deps, others })
  const tx = { actor, seq, start, key, ...operation, pred: targets.map(id), hash: changeHash(body), deps }
  return { tx, bytes: chunk(1, body).toString("hex") }
}

export function modelHistory(schedule, continuation) {
  const { actors } = schedule
  const validActor = a => typeof a === "string" && /^(?:[0-9a-f]{2})+$/.test(a)
  if (actors.length !== 3 || new Set(actors).size !== 3 || !actors.every(validActor)) {
    throw Error("expected three distinct actors")
  }
  const history = [], replicas = actors.map(() => new Set())
  const validReplica = i => Number.isInteger(i) && i >= 0 && i < replicas.length
  function advance({ at, from, edit }) {
    if (!validReplica(at) || (edit ? from !== undefined : !validReplica(from))) {
      throw Error("expected a local edit or a delivery between replicas")
    }
    const known = replicas[at]
    const before = project(history, known)
    const delta = []
    if (edit) {
      const change = author(before, actors[at], edit)
      if (change) {
        history.push(change)
        known.add(change.tx.hash)
        delta.push(change.bytes)
      }
    } else {
      for (const { tx, bytes } of history) {
        if (replicas[from].has(tx.hash) && !known.has(tx.hash)) {
          known.add(tx.hash)
          delta.push(bytes)
        }
      }
    }
    return { before: before.cut, after: project(history, known).cut, delta }
  }

  const steps = schedule.steps.map(advance)
  if (!history.length || replicas.some(known => known.size !== history.length)) {
    throw Error("expected nonempty converged history")
  }
  // An optional edit resumes one actor on its own after the common cut.
  if (continuation) steps.push(advance(continuation))
  return { steps, final: steps.at(-1).after }
}
