// Model the effective operation, not just the visible result of an edit.
import { createHash } from "node:crypto"
import { change, del, project, tagged, transaction, visible } from "./register-vectors.js"

const cut = history => ({ ...project(history), transactions: history.map(transaction) })
const put = (key, value) => ["put", [key], tagged(value)]

function applyPuts(history, actor, puts) {
  let result = history
  for (const [key, value] of puts) {
    const candidates = visible(result, key)
    const keepWinner = candidates.at(-1).value === value
    if (keepWinner && candidates.length === 1) continue
    if (result !== history) throw Error("expected at most one effective put per transaction")
    // Keeping the winner still depends on *all* heads. Only the delete's
    // predecessor list omits the winning operation, preserving its ID.
    const op = keepWinner
      ? change(history, actor, [key, del], undefined, candidates.slice(0, -1))
      : change(history, actor, [key, value])
    result = [...history, op]
  }
  return result
}

function vector(id, siblings, local, {
  key = "x", actor = "dd", base = null, baseKey = key, branches = ["bb", "bb00", "bc"], secondStart,
} = {}) {
  const root = change([], "aa", [baseKey, base])
  const before = [root, ...siblings.map((value, i) =>
    change([root], branches[i], [key, value], i === 1 ? secondStart : undefined))]
  const puts = [[key, local]]
  if (baseKey !== key) puts.unshift([baseKey, base]) // redundant put before the effective one
  const after = applyPuts(before, actor, puts)

  // The delayed sibling knows only the base. Give it a distinct value and
  // then resolve the resulting conflict with the third scalar.
  const scalars = [false, true, null]
  const late = change([root], "cc", [key, scalars.find(v => v !== base && v !== local)])
  const joined = [...after, late]
  const next = scalars.find(v => v !== local && v !== late.value)
  const final = change(joined, after === before ? actor : "ee", [key, next])
  return {
    id, actor, edit: puts.map(([k, v]) => put(k, v)), late: late.bytes,
    continueActor: final.actor, continueEdit: [put(key, next)],
    before: cut(before), after: cut(after), joined: cut(joined), continued: cut([...joined, final]),
  }
}

export function putVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit nonnegative integer seed")
  const labels = createHash("sha256").update(`put-v1:${seed}`).digest("hex")
  return [
    vector("singleton-null", [null], null, { base: false }),
    vector("singleton-bool", [false], false),
    vector("put-winner", [false, true], true),
    vector("equal-winner", [true, true], true),
    vector("put-loser", [false, true], false),
    vector("novel", [false, true], null),
    vector("three-way", [true, false, true], true),
    vector("mixed", [false], true, { baseKey: "b" }),
    vector("resume-winner", [false, true], true, { branches: ["0100", "02"], actor: "02" }),
    vector("counter-gap", [true, false], false, { branches: ["bb00", "bb"], secondStart: 10 }),
    vector(`seeded-${seed}`, [true, false], true, { key: "k/~" + labels.slice(0, 8), actor: "10" + labels.slice(8, 16) }),
  ]
}
