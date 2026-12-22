import { isDeepStrictEqual } from "node:util"
import { validateScenario } from "./schema.js"
import { evaluate, evaluateWithOracle } from "./evaluate.js"

function signature(r) {
  if (r.status !== "failed") return null
  if (r.path) return { kind: "diff", path: r.path, expected: r.expected, actual: r.actual }
  if (r.error) return { kind: "reject", error: r.error }
  return null
}

function sameFailure(target, candidate, { hasOracle }) {
  if (!target || !candidate || target.kind !== candidate.kind) return false
  if (target.kind === "diff") {
    if (target.path !== candidate.path) return false
    // Without an oracle guarding scenario validity, require exact expected/actual match
    // so shrinking cannot turn a 2-head bug into a 0-head empty doc or break literal expects.
    if (!hasOracle) {
      return (
        isDeepStrictEqual(target.expected, candidate.expected) &&
        isDeepStrictEqual(target.actual, candidate.actual)
      )
    }
    return true
  }
  return target.error === candidate.error
}

async function runCandidate(scenario, pair, pool, oracle) {
  try {
    validateScenario(scenario)
  } catch {
    return null
  }
  let oracleResult
  if (oracle) {
    const matrix = scenario.category === "interop"
    oracleResult = await evaluate(scenario, matrix ? [oracle, oracle] : [oracle], pool)
    // In differential shrinking, the oracle must keep passing on every reduced candidate.
    if (oracleResult.status !== "passed") return null
  }
  return evaluateWithOracle(scenario, pair, pool, { oracle, oracleResult })
}

export async function shrinkScenario(original, pair, pool, { oracle } = {}) {
  if (oracle) {
    const matrix = original.category === "interop"
    const oracleInitial = await evaluate(original, matrix ? [oracle, oracle] : [oracle], pool)
    if (oracleInitial.status !== "passed") {
      throw Error("oracle " + oracle + " did not pass on original scenario (" + oracleInitial.status + ")")
    }
  }
  const initial = await runCandidate(original, pair, pool, oracle)
  const target = initial && signature(initial)
  if (!target) {
    throw Error(
      "scenario did not fail semantically (status: " + (initial?.status || "invalid") + ")",
    )
  }

  let best = structuredClone(original)
  let attempts = 0
  const hasOracle = Boolean(oracle)
  const accepts = async (cand) => {
    attempts++
    const r = await runCandidate(cand, pair, pool, oracle)
    return Boolean(r && sameFailure(target, signature(r), { hasOracle }))
  }

  // Phase 1: delta-debug removable steps (coarse-to-fine blocks).
  let n = 2
  while (best.steps.length > 2) {
    const len = best.steps.length
    const size = Math.max(1, Math.ceil(len / n))
    let reduced = false
    for (let i = 0; i < len; i += size) {
      const steps = [...best.steps.slice(0, i), ...best.steps.slice(i + size)]
      const cand = { ...best, steps }
      if (await accepts(cand)) {
        best = cand
        n = Math.max(n - 1, 2)
        reduced = true
        break
      }
    }
    if (!reduced) {
      if (n >= len) break
      n = Math.min(n * 2, len)
    }
  }

  // Phase 2: drop individual mutations inside multi-mutation edit steps.
  for (let i = 0; i < best.steps.length; i++) {
    const step = best.steps[i]
    if (step.op !== "edit" || step.do.length <= 1) continue
    let j = 0
    while (j < best.steps[i].do.length && best.steps[i].do.length > 1) {
      const nextDo = best.steps[i].do.filter((_, idx) => idx !== j)
      const steps = best.steps.map((s, idx) => (idx === i ? { ...s, do: nextDo } : s))
      const cand = { ...best, steps }
      if (await accepts(cand)) best = cand
      else j++
    }
  }

  // Phase 3: drop spans from updateSpans mutations, last first.
  for (let i = 0; i < best.steps.length; i++) {
    for (let j = 0; j < (best.steps[i].do?.length ?? 0); j++) {
      if (best.steps[i].do[j][0] !== "updateSpans") continue
      for (let k = best.steps[i].do[j][2].length - 1; k >= 0; k--) {
        const cand = structuredClone(best)
        cand.steps[i].do[j][2].splice(k, 1)
        if (await accepts(cand)) best = cand
      }
    }
  }

  // Phase 4: shrink string/text payloads inside edits by Unicode scalar count.
  for (let i = 0; i < best.steps.length; i++) {
    const step = best.steps[i]
    if (step.op !== "edit") continue
    for (let j = 0; j < step.do.length; j++) {
      const m = best.steps[i].do[j]
      const getText = (mut) => {
        if (mut[0] === "splice") return mut[4]
        if ((mut[0] === "put" || mut[0] === "insert") && mut[2]) {
          if (typeof mut[2].str === "string") return mut[2].str
          if (typeof mut[2].text === "string") return mut[2].text
        }
        return null
      }
      const setText = (mut, txt) => {
        if (mut[0] === "splice") return [mut[0], mut[1], mut[2], mut[3], txt]
        const key = typeof mut[2].str === "string" ? "str" : "text"
        return [mut[0], mut[1], { [key]: txt }]
      }
      const current = getText(m)
      if (!current || Array.from(current).length <= 1) continue
      let scalars = Array.from(current)
      while (scalars.length > 1) {
        const half = scalars.slice(0, Math.floor(scalars.length / 2))
        const nextMut = setText(best.steps[i].do[j], half.join(""))
        const steps = best.steps.map((s, si) =>
          si === i ? { ...s, do: s.do.map((x, mi) => (mi === j ? nextMut : x)) } : s,
        )
        const cand = { ...best, steps }
        if (await accepts(cand)) {
          best = cand
          scalars = half
        } else {
          break
        }
      }
    }
  }

  return {
    originalSteps: original.steps.length,
    shrunkSteps: best.steps.length,
    attempts,
    changed: !isDeepStrictEqual(original, best),
    scenario: best,
  }
}
