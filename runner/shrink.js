import { isDeepStrictEqual } from "node:util"
import { compact, validateScenario } from "./schema.js"
import { evaluate, evaluateWithOracle } from "./evaluate.js"

function signature(r) {
  // An infrastructure error without a crash, such as a wrong version, says nothing about the schedule.
  if (r?.crash) return { kind: "crash", crash: r.crash }
  if (r?.status !== "failed") return null
  if (r.path) return { kind: "diff", path: r.path, expected: r.expected, actual: r.actual }
  if (r.error) return { kind: "reject", error: r.error }
  return null
}

function sameFailure(target, candidate, { hasOracle }) {
  // With an oracle guarding scenario validity, the same path is enough. Without one, require the exact
  // values, so shrinking cannot turn a 2-head bug into a 0-head empty doc or break literal expects.
  if (hasOracle && target.kind === "diff" && candidate?.kind === "diff") return target.path === candidate.path
  return isDeepStrictEqual(target, candidate)
}

// Remove ever smaller blocks of items while a smaller list is still accepted.
async function reduce(items, min, accepts) {
  let blocks = 2
  while (items.length > min) {
    const size = Math.ceil(items.length / blocks)
    let reduced = false
    for (let i = 0; i < items.length && !reduced; i += size) {
      const fewer = items.toSpliced(i, size)
      if (fewer.length < min || !(await accepts(fewer))) continue
      items = fewer
      blocks = Math.max(blocks - 1, 2)
      reduced = true
    }
    if (reduced) continue
    if (size === 1) break
    blocks = Math.min(blocks * 2, items.length)
  }
  return items
}

// Drop a step with every later step that needs its document or its result.
function withoutStep(steps, index) {
  const docs = new Set(),
    names = new Set()
  return steps.filter((s, i) => {
    const uses = [...[s.data].flat(), s.before, s.after, s.patches, s.at, s.since, s.same, s.cursor, s.element?.[0], s.state, s.smallerThan]
    if (i !== index && !docs.has(s.doc) && !docs.has(s.from) && !docs.has(s.peer) && !uses.some((n) => names.has(n))) return true
    if (s.actor) docs.add(s.doc)
    if (s.as) names.add(s.as)
    return false
  })
}

// Where a mutation holds text that can be shortened.
function texts([action, , value]) {
  if (action === "splice") return [[4]]
  if (action === "updateSpans") return value.flatMap((s, i) => (s.text ? [[2, i, "text"]] : []))
  if (action !== "put" && action !== "insert") return []
  return ["str", "text"].filter((tag) => typeof value[tag] === "string").map((tag) => [2, tag])
}

export async function shrinkScenario(scenario, pair, pool, { oracle } = {}) {
  // A known failure can be shrunk like any other.
  const { xfail, ...rest } = scenario
  const original = validateScenario(rest)
  let attempts = 0
  // In differential shrinking, the oracle must pass on every candidate.
  const run = async (candidate) => {
    if (!oracle) return { result: await evaluate(candidate, pair, pool) }
    const oracleResult = await evaluate(candidate, candidate.category === "interop" ? [oracle, oracle] : [oracle], pool)
    if (oracleResult.status !== "passed") return { oracleStatus: oracleResult.status }
    return { result: await evaluateWithOracle(candidate, pair, pool, { oracle, oracleResult }) }
  }
  const { result, oracleStatus } = await run(original)
  if (oracleStatus) throw Error("oracle " + oracle + " did not pass on original scenario (" + oracleStatus + ")")
  const target = signature(result)
  if (!target) throw Error("scenario has no failure to shrink (status: " + result.status + ")")

  // Removing steps can remove the need for a capability, so keep only those that no step shows.
  let best = structuredClone(compact(original))
  const accepts = async (candidate) => {
    let full
    try {
      full = validateScenario(candidate)
    } catch {
      return false
    }
    attempts++
    if (!sameFailure(target, signature((await run(full)).result), { hasOracle: Boolean(oracle) })) return false
    best = candidate
    return true
  }
  // Try a value in place of the one at a path within the best scenario so far.
  const at = (path) => path.reduce((o, k) => o[k], best)
  const acceptsAt = (path) => (value) => {
    const candidate = structuredClone(best)
    path.slice(0, -1).reduce((o, k) => o[k], candidate)[path.at(-1)] = value
    return accepts(candidate)
  }
  const reduceAt = (path, min) => reduce(at(path), min, acceptsAt(path))

  // Whole documents and results first, then blocks of steps.
  for (let i = 0; i < best.steps.length; ) {
    const { actor, as } = best.steps[i]
    if (!((actor || as) && (await acceptsAt(["steps"])(withoutStep(best.steps, i))))) i++
  }
  await reduceAt(["steps"], 2)
  for (const i of best.steps.keys()) {
    if (!best.steps[i].do) continue
    await reduceAt(["steps", i, "do"], 1)
    for (const j of best.steps[i].do.keys()) {
      const mutation = ["steps", i, "do", j]
      if (at(mutation)[0] === "updateSpans") await reduceAt([...mutation, 2], 0)
      for (const path of texts(at(mutation))) {
        const accept = acceptsAt([...mutation, ...path])
        await reduce(Array.from(at([...mutation, ...path])), 1, (scalars) => accept(scalars.join("")))
      }
    }
  }

  return {
    originalSteps: original.steps.length,
    shrunkSteps: best.steps.length,
    attempts,
    changed: !isDeepStrictEqual(original.steps, best.steps),
    scenario: compact(validateScenario(best)),
  }
}
