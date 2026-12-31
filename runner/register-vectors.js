// One root operation per change; the resolver may resume a branch actor. Derive predecessor
// sets and observations from causal cuts, without reading the encoded chunks.
import { createHash } from "node:crypto"
import { changeBody, changeHash, chunk } from "./format.js"

const del = Symbol("delete")
const tagged = value => value === null ? { null: null } : { bool: value }
const opId = op => `${op.counter}@${op.actor}`
const pointer = key => "/" + key.replaceAll("~", "~0").replaceAll("/", "~1")

// Lowercase hex compares in byte order, including a proper prefix.
function visible(history, key) {
  const overwritten = new Set(history.flatMap(op => op.pred))
  return history.filter(op => op.key === key && op.value !== del && !overwritten.has(op))
    .sort((a, b) => a.counter - b.counter || (a.actor < b.actor ? -1 : 1))
}

function tips(history) {
  const parents = new Set(history.flatMap(op => op.deps))
  return history.map(op => op.hash).filter(hash => !parents.has(hash)).sort()
}

function change(history, actor, [key, value],
  counter = 1 + Math.max(0, ...history.map(op => op.counter)), pred = visible(history, key)) {
  const deps = tips(history)
  const seq = 1 + history.filter(op => op.actor === actor).length
  const others = pred.map(op => op.actor).filter(id => id !== actor).sort()
  const links = pred.map(op => [[actor, ...others].indexOf(op.actor), op.counter]) // author occupies slot zero
  const action = value === del ? 3 : 1
  const meta = value === true ? 2 : value === false ? 1 : 0
  const body = changeBody([{ key, action, meta, links }], { actor, seq, others, start: counter, deps })
  return {
    key, value, actor, seq, counter, pred, deps,
    hash: changeHash(body), bytes: chunk(1, body).toString("hex"),
  }
}

function project(history) {
  const state = {}, conflicts = {}, graph = {}, actors = {}
  for (const { hash, deps, actor } of history) {
    graph[hash] = deps
    actors[hash] = actor
  }
  for (const key of new Set(history.map(op => op.key))) {
    const candidates = visible(history, key)
    if (!candidates.length) continue
    state[key] = tagged(candidates.at(-1).value)
    if (candidates.length > 1) {
      conflicts[pointer(key)] = Object.fromEntries(candidates.map(op => [opId(op), tagged(op.value)]))
    }
  }
  return {
    observation: { state, objects: {}, conflicts, heads: tips(history), graph, actors },
    batch: history.map(op => op.bytes),
  }
}

function transaction({ actor, seq, counter, key, value, pred, hash, deps }) {
  const edit = value === del ? { action: "del" } : { action: "put", value: tagged(value) }
  return { actor, seq, start: counter, key, ...edit, pred: pred.map(opId), hash, deps }
}

export { change, del, project, tagged, transaction, visible }

function buildVector(persist, id, base, left, right, resolution, { rightStart, actor = "dd", leftActor = "bb00", rightActor = "bb" } = {}) {
  const b = change([], "aa", base)
  const l = change([b], leftActor, left)
  const r = change([b], rightActor, right, rightStart)
  const joined = [b, l, r]
  const final = change(joined, actor, resolution)
  const { key, value } = final
  const history = [...joined, final]
  const result = {
    id, transactions: history.map(transaction),
    base: project([b]), left: project([b, l]), right: project([b, r]),
    joined: project(joined), resolved: project(history),
    resolve: [value === del ? ["del", [key]] : ["put", [key], tagged(value)]], actor,
  }
  if (!persist) return result

  // A delete remains a dependency, but it is not a visible predecessor.
  const next = change(history, "ee", [key, value !== true])
  result.transactions.push(transaction(next))
  result.continued = project([...history, next])
  result.continueEdit = [["put", [key], tagged(next.value)]]
  result.continueActor = next.actor
  return result
}

export function registerVectors(seed) {
  return vectors(seed, false)
}

export function persistenceVectors(seed) {
  return vectors(seed, true)
}

function vectors(seed, persist) {
  const vector = (...args) => buildVector(persist, ...args)
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  const labels = createHash("sha256").update(`register-v1:${seed}`).digest("hex")
  const key = "k" + labels.slice(0, 8)
  return [
    vector("distinct-keys", ["base", null], ["a", false], ["b", null], ["a", true]),
    vector("different-values", ["base", null], ["a/~", false], ["a/~", null], ["a/~", true]),
    vector("different-delete", ["x", null], ["x", true], ["x", false], ["x", del]),
    vector("equal-values", ["x", false], ["x", true], ["x", true], ["x", del]),
    vector("delete-put", ["x", null], ["x", del], ["x", false], ["x", true]),
    vector("both-delete", ["x", false], ["x", del], ["x", del], ["x", true]),
    // Numeric order opposes both actor order and decimal string order.
    vector("counter-gap", ["base", null], ["x", null], ["x", false], ["x", true], { rightStart: 10 }),
    // The shorter actor wins, then resumes. Its own ID is slot zero but
    // comes second in predecessor order, so table order cannot break a tie.
    vector("resume-winner", ["x", null], ["x", true], ["x", false], ["x", null],
      { leftActor: "0100", rightActor: "02", actor: "02" }),
    vector(`seeded-${seed}`, ["b" + labels.slice(8, 16), null], [key, true], [key, null], [key, false],
      { actor: "10" + labels.slice(16, 24) }),
  ]
}
