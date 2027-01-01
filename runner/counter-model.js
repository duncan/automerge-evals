// Root registers of null, Boolean, integer and counter values, one operation per
// change. Branch by editing an earlier history; join by including each
// transaction once, in any dependency-first order.
import { changeBody, changeHash, chunk, sleb } from "./format.js"

// Every input fits 32 signed bits, so a total over this many changes is at
// most 2^37 from zero and exact in a Number.
const limit = 64
const id = tx => `${tx.start}@${tx.actor}`
// Lowercase hex sorts in byte order, including actors with a shared prefix.
const compare = (a, b) => a.start - b.start || (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0)
const escape = key => key.replaceAll("~", "~0").replaceAll("/", "~1")
export const isCounter = value => Object.hasOwn(value, "counter")
export const increase = (value, delta) => ({ counter: String(Number(value.counter) + Number(delta)) })

function project(history) {
  if (history.length > limit) throw Error(`expected at most ${limit} changes`)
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
    // An increment adds to each counter it names and removes anything else. It
    // is never an assignment, and a counter removed by another branch stays so.
    for (const pred of tx.pred) {
      const target = live.get(pred)
      if (tx.action === "inc" && target && isCounter(target.value)) {
        target.value = increase(target.value, tx.delta)
      } else live.delete(pred)
    }
    if (tx.action === "put") live.set(id(tx), { tx, value: tx.value })
  }
  // The assignment ranks a counter, whoever incremented it last.
  const sorted = [...live.values()].sort((a, b) => compare(a.tx, b.tx))
  const registers = Map.groupBy(sorted, ({ tx }) => tx.key)
  return { registers, sequences, maxOp, heads: [...tips].sort(), graph, actors }
}

export function counterCut(history) {
  const { registers, heads, graph, actors } = project(history)
  const state = [], conflicts = {}
  for (const [key, candidates] of registers) {
    state.push([key, candidates.at(-1).value])
    if (candidates.length > 1) {
      conflicts["/" + escape(key)] = Object.fromEntries(candidates.map(({ tx, value }) => [id(tx), value]))
    }
  }
  return {
    observation: { state: Object.fromEntries(state), objects: {}, conflicts, heads, graph, actors },
    batch: history.map(tx => tx.bytes),
  }
}

const int32 = text => typeof text === "string" && /^(?:0|-?[1-9][0-9]{0,9})$/.test(text) && Number(text) === (Number(text) | 0)

export function scalar(value) {
  const entries = value && typeof value === "object" ? Object.entries(value) : []
  if (entries.length !== 1) return false
  const [[tag, payload]] = entries
  return tag === "null" ? payload === null : tag === "bool" ? typeof payload === "boolean"
    : ["int", "counter"].includes(tag) && int32(payload)
}

function same(a, b) {
  const [[tag, payload]] = Object.entries(a)
  return Object.hasOwn(b, tag) && b[tag] === payload
}

// Candidates are in ascending order, each with its current value. The targets
// are the ones that the edit supersedes or, for a counter, increments.
export function intent(edit, candidates) {
  const [action, , value] = edit
  if (action === "del" && edit.length === 2 && candidates.length) return { action, targets: candidates }
  if (action === "inc" && edit.length === 3 && int32(value)) {
    if (!candidates.some(c => isCounter(c.value))) throw Error("expected a counter to increment")
    return { action, delta: value, targets: candidates }
  }
  if (action !== "put" || edit.length !== 3 || !scalar(value)) {
    throw Error("expected a put of a tagged scalar, an increment or a delete of a present key")
  }
  // Pinned repeat-put behavior: keep the winner, delete only losers. A counter
  // repeats at its current total, not at the value it was assigned.
  const winner = candidates.at(-1)
  if (winner && same(winner.value, value)) return { action: "del", targets: candidates.slice(0, -1) }
  return { action, value: { ...value }, targets: candidates }
}

// The action and value columns. An increment's delta is stored as an integer,
// and a delete has no value, which the writer stores as null.
export function encode({ action, value, delta }) {
  if (action === "del") return { action: 3, meta: 0 }
  if (value && "null" in value) return { action: 1, meta: 0 }
  if (value && "bool" in value) return { action: 1, meta: value.bool ? 2 : 1 }
  const bytes = sleb(delta ?? value.int ?? value.counter)
  return {
    action: action === "inc" ? 5 : 1,
    meta: bytes.length * 16 + (value && isCounter(value) ? 8 : 4),
    value: bytes.toString("hex"),
  }
}

// Edit the author's current view. A start override leaves a gap in operation
// counters, never in the actor's sequence.
export function counterEdit(history, actor, edit, startOverride = undefined) {
  if (typeof actor !== "string" || !/^(?:[0-9a-f]{2})+$/.test(actor)) throw Error("expected actor hex")
  const path = edit[1], key = path?.[0]
  if (!Array.isArray(path) || path.length !== 1 || typeof key !== "string" || !key || !key.isWellFormed()) {
    throw Error("expected a root key")
  }
  const { registers, sequences, maxOp, heads: deps } = project(history)
  const start = startOverride ?? maxOp + 1
  if (!Number.isSafeInteger(start) || start <= maxOp) throw Error("expected a start above every known operation")
  const { targets, ...operation } = intent(edit, registers.get(key) ?? [])
  if (operation.action === "del" && !targets.length) return [...history]
  if (history.length === limit) throw Error(`expected at most ${limit} changes`)

  const named = targets.map(({ tx }) => tx)
  const others = [...new Set(named.map(tx => tx.actor))].filter(a => a !== actor).sort()
  const table = [actor, ...others]
  const row = { key, ...encode(operation), links: named.map(tx => [table.indexOf(tx.actor), tx.start]) }
  const seq = (sequences.get(actor) ?? 0) + 1
  const body = changeBody([row], { actor, seq, start, deps, others })
  const hash = changeHash(body), bytes = chunk(1, body).toString("hex")
  return [...history, { actor, seq, start, key, ...operation, pred: named.map(id), deps, hash, bytes }]
}
