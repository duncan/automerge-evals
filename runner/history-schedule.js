import { createHash } from "node:crypto"

export function historySchedule(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  let draw = 0
  const pick = items => {
    const bytes = createHash("sha256").update(`history-v1:${seed}:${draw++}`).digest()
    return items[bytes.readUInt32BE() % items.length]
  }
  const actors = ["bb", "bb00", "bc"]
  const replicas = [0, 1, 2]
  const steps = []
  const values = [null, false, true]
  const other = value => pick(values.filter(v => v !== value))
  const put = (at, key, value) => steps.push({ at, edit: ["put", [key], value === null ? { null: null } : { bool: value }] })
  const del = (at, key) => steps.push({ at, edit: ["del", [key]] })

  // Track a run of edits by its last effective step number (push's return
  // value). No delivery can split a run, so this avoids empty transfers
  // without needing to predict whether every individual put takes effect.
  const known = replicas.map(() => new Set())
  function take(at, from) {
    if (![...known[from]].some(id => !known[at].has(id))) return
    steps.push({ at, from })
    for (const id of known[from]) known[at].add(id)
  }

  // Three concurrent counter-1 assignments. Resolve overlapping pairs on
  // separate branches, once with equal values and once choosing bc's value.
  const a = pick([0, 1]), b = 1 - a, c = 2
  const key = pick(["x", "a/~", "🌱", "flag"])
  const same = pick(values), distinct = other(same)
  known[a].add(put(a, key, same))
  put(a, key, same) // redundant singleton
  known[b].add(put(b, key, same))
  known[c].add(put(c, key, distinct))
  take(a, b)
  put(a, key, same)
  del(a, key)
  known[a].add(put(a, key, pick(values)))
  take(b, c)
  known[b].add(put(b, key, distinct))

  // Resume c after importing a longer branch, but not b's resolution.
  take(c, a)
  put(c, "é", same)
  known[c].add(put(c, "e\u0301", distinct))

  // Burst pairs need no register oracle: even if the first put is a
  // no-op, its key is present and the second edit always changes history.
  const rounds = pick([2, 3, 4])
  const keys = [key, pick(["é", "e\u0301"]), "k/~"]
  for (let i = 0; i < rounds; i++) {
    const at = pick(replicas)
    const from = pick(replicas.filter(r => r !== at))
    if (pick([true, false])) take(at, from)
    else take(from, at)
    const k = pick(keys), value = pick(values)
    put(at, k, value)
    known[at].add(pick([true, false]) ? del(at, k) : put(at, k, other(value)))
  }

  const hub = pick(replicas)
  for (const r of replicas) take(hub, r)
  for (const r of replicas) take(r, hub)
  return { seed, actors, steps }
}
