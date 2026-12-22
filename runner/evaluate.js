import { isDeepStrictEqual } from "node:util"
import { Rejection } from "./adapter.js"
import { readUpstreamBinary } from "./schema.js"

export class Difference extends Error {
  constructor(path, expected, actual) {
    super("difference at " + path)
    Object.assign(this, { path, expected, actual })
  }
}
export class InconclusiveError extends Error {}
const escapeSegment = (k) => String(k).replaceAll("~", "~0").replaceAll("/", "~1")

export function compare(expected, actual, path = "$") {
  if (isDeepStrictEqual(expected, actual)) return
  if (
    expected &&
    actual &&
    typeof expected === "object" &&
    typeof actual === "object" &&
    Array.isArray(expected) === Array.isArray(actual)
  ) {
    if (Array.isArray(expected)) {
      const len = Math.min(expected.length, actual.length)
      for (let i = 0; i < len; i++) compare(expected[i], actual[i], path + "/" + i)
      if (expected.length !== actual.length)
        throw new Difference(path + "/length", expected.length, actual.length)
    }
    const expKeys = Object.keys(expected),
      actKeys = Object.keys(actual)
    for (const k of new Set([...expKeys, ...actKeys])) {
      const seg = path + "/" + escapeSegment(k)
      if (!Object.hasOwn(expected, k) || !Object.hasOwn(actual, k)) {
        // Preserve full single-key tagged value comparisons (e.g. { int: "-4" } vs { str: "-4" }).
        if (expKeys.length === 1 && actKeys.length === 1)
          throw new Difference(seg, expected, actual)
        throw new Difference(
          seg,
          Object.hasOwn(expected, k) ? { [k]: expected[k] } : {},
          Object.hasOwn(actual, k) ? { [k]: actual[k] } : {},
        )
      }
      compare(expected[k], actual[k], seg)
    }
  }
  throw new Difference(path, expected, actual)
}

// These rules hold for every history, whatever the basis of the scenario that produced it.
export function checkHistory(observation) {
  try {
    verifyHistory(observation)
  } catch (e) {
    throw Object.assign(e, { basis: "invariant", source: "history consistency" })
  }
}

// In a complete history, tips are precisely the changes no other change depends on.
function verifyHistory({ heads, graph }) {
  const tips = new Set(Object.keys(graph))
  const children = new Map([...tips].map((k) => [k, 0]))
  for (const [hash, deps] of Object.entries(graph)) {
    for (const dep of deps) {
      if (!Object.hasOwn(graph, dep)) throw new Difference(hash + "/dependency", "known hash", dep)
      tips.delete(dep)
      children.set(dep, children.get(dep) + 1)
    }
    compare([...deps].sort(), deps, hash + "/deps")
  }
  compare([...tips].sort(), heads, "heads")
  const reached = new Set(),
    pending = [...tips]
  while (pending.length) {
    const hash = pending.pop()
    reached.add(hash)
    for (const dep of graph[hash]) {
      children.set(dep, children.get(dep) - 1)
      if (!children.get(dep)) pending.push(dep)
    }
  }
  compare(Object.keys(graph).length, reached.size, "reachable changes")
}

// Reduce a finite DAG to its transitive reduction (identical causal partial order,
// independent of redundant same-actor dependency edges across releases).
export function transitiveReduction(graph) {
  const nodes = Object.keys(graph)
  const ancestors = new Map()
  function reach(u) {
    if (ancestors.has(u)) return ancestors.get(u)
    const set = new Set()
    for (const v of graph[u]) {
      set.add(v)
      for (const a of reach(v)) set.add(a)
    }
    ancestors.set(u, set)
    return set
  }
  for (const u of nodes) reach(u)
  const reduced = {}
  for (const u of nodes) {
    const deps = graph[u]
    reduced[u] = deps.filter((v) => !deps.some((w) => w !== v && reach(w).has(v)))
  }
  return reduced
}

// Check whether two finite DAGs have isomorphic causal partial orders, ignoring hash labels.
// Throws InconclusiveError if the backtracking search budget is exhausted.
export function dagsIsomorphic(graphA, graphB, { limit = 100000 } = {}) {
  const a = transitiveReduction(graphA)
  const b = transitiveReduction(graphB)
  const nodesA = Object.keys(a),
    nodesB = Object.keys(b)
  if (nodesA.length !== nodesB.length) return false

  // Fast path: identical node hashes and dependency sets regardless of key insertion order.
  let exact = true
  for (const u of nodesA) {
    if (!Object.hasOwn(b, u) || a[u].length !== b[u].length) {
      exact = false
      break
    }
    const da = [...a[u]].sort(),
      db = [...b[u]].sort()
    for (let i = 0; i < da.length; i++) {
      if (da[i] !== db[i]) {
        exact = false
        break
      }
    }
    if (!exact) break
  }
  if (exact) return true

  const edges = (g) => {
    const out = new Map(),
      rev = new Map()
    for (const u of Object.keys(g)) {
      out.set(u, new Set(g[u]))
      rev.set(u, new Set())
    }
    for (const [u, deps] of Object.entries(g)) for (const v of deps) rev.get(v).add(u)
    return { out, rev }
  }
  const ea = edges(a),
    eb = edges(b)
  // Re-canonicalize colors jointly across both graphs so color IDs match between a and b.
  const refineJoint = () => {
    const sigA = new Map(),
      sigB = new Map()
    const init = (g, e, sig) => {
      const depth = new Map()
      const d = (u) => {
        if (depth.has(u)) return depth.get(u)
        const v = g[u].length ? 1 + Math.max(...g[u].map(d)) : 0
        depth.set(u, v)
        return v
      }
      for (const u of Object.keys(g)) sig.set(u, `${d(u)}:${e.out.get(u).size}:${e.rev.get(u).size}`)
    }
    init(a, ea, sigA)
    init(b, eb, sigB)
    let prevCount = 0
    for (let iter = 0; iter < nodesA.length; iter++) {
      const nextA = new Map(),
        nextB = new Map()
      const distinct = new Set()
      for (const [e, sig, next] of [
        [ea, sigA, nextA],
        [eb, sigB, nextB],
      ]) {
        for (const u of sig.keys()) {
          const outs = [...e.out.get(u)].map((v) => sig.get(v)).sort().join(",")
          const ins = [...e.rev.get(u)].map((v) => sig.get(v)).sort().join(",")
          const color = `${sig.get(u)}|${outs}|${ins}`
          next.set(u, color)
          distinct.add(color)
        }
      }
      const id = new Map([...distinct].sort().map((c, i) => [c, String(i)]))
      for (const [u, c] of nextA) sigA.set(u, id.get(c))
      for (const [u, c] of nextB) sigB.set(u, id.get(c))
      if (distinct.size === prevCount) break
      prevCount = distinct.size
    }
    return [sigA, sigB]
  }
  const [sigA, sigB] = refineJoint()
  const buckets = (nodes, sig) => {
    const m = new Map()
    for (const u of nodes) {
      const k = sig.get(u)
      if (!m.has(k)) m.set(k, [])
      m.get(k).push(u)
    }
    return m
  }
  const ba = buckets(nodesA, sigA),
    bb = buckets(nodesB, sigB)
  if (ba.size !== bb.size) return false
  for (const [k, list] of ba) if ((bb.get(k)?.length ?? 0) !== list.length) return false
  const order = [...nodesA].sort((x, y) => ba.get(sigA.get(x)).length - ba.get(sigA.get(y)).length)
  const mapAB = new Map(),
    usedB = new Set()
  let steps = 0
  function search(idx) {
    if (idx === order.length) return true
    if (++steps > limit) throw new InconclusiveError("DAG isomorphism search budget exceeded")
    const u = order[idx]
    for (const v of bb.get(sigA.get(u))) {
      if (usedB.has(v)) continue
      let ok = true
      for (const [u2, v2] of mapAB) {
        if (ea.out.get(u).has(u2) !== eb.out.get(v).has(v2)) {
          ok = false
          break
        }
        if (ea.out.get(u2).has(u) !== eb.out.get(v2).has(v)) {
          ok = false
          break
        }
      }
      if (!ok) continue
      mapAB.set(u, v)
      usedB.add(v)
      if (search(idx + 1)) return true
      mapAB.delete(u)
      usedB.delete(v)
    }
    return false
  }
  return search(0)
}

// Canonical JSON string with sorted object keys for deterministic value-set comparison.
export function canonicalJson(v) {
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]"
  if (v && typeof v === "object")
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k]))
        .join(",") +
      "}"
    )
  return JSON.stringify(v)
}

// Derive distinct sorted conflict values from an observation (either explicit conflictValues
// or projected from op-ID-keyed conflicts).
export function extractConflictValues(obs) {
  const raw =
    obs.conflictValues !== undefined
      ? obs.conflictValues
      : Object.fromEntries(
          Object.entries(obs.conflicts || {}).map(([ptr, entries]) => [ptr, Object.values(entries)]),
        )
  const out = {}
  for (const [ptr, vals] of Object.entries(raw)) {
    const unique = new Map()
    for (const v of vals) unique.set(canonicalJson(v), v)
    if (unique.size > 1) {
      out[ptr] = [...unique.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v)
    }
  }
  return out
}

// Compare two independent executions on semantic state, identity, conflicts and causal DAG shape,
// without requiring byte-identical fresh change hashes.
export function compareWithOracle(
  oracleObs,
  candidateObs,
  { compareConflicts = true, compareConflictValues = false } = {},
) {
  const keys = new Set([...Object.keys(oracleObs), ...Object.keys(candidateObs)])
  for (const as of keys) {
    if (!Object.hasOwn(oracleObs, as) || !Object.hasOwn(candidateObs, as))
      throw new Difference("oracle/" + as, Object.keys(oracleObs), Object.keys(candidateObs))
    const o = oracleObs[as],
      c = candidateObs[as]
    compare(o.state, c.state, "oracle/" + as + "/state")
    compare(o.objects, c.objects, "oracle/" + as + "/objects")
    if (compareConflicts) compare(o.conflicts, c.conflicts, "oracle/" + as + "/conflicts")
    else if (compareConflictValues)
      compare(
        extractConflictValues(o),
        extractConflictValues(c),
        "oracle/" + as + "/conflictValues",
      )
    compare(o.heads.length, c.heads.length, "oracle/" + as + "/headCount")
    compare(
      Object.keys(o.graph).length,
      Object.keys(c.graph).length,
      "oracle/" + as + "/changeCount",
    )
    if (!dagsIsomorphic(o.graph, c.graph))
      throw new Difference("oracle/" + as + "/graph", transitiveReduction(o.graph), transitiveReduction(c.graph))
  }
}

export async function execute(s, writer, reader, result) {
  const bindings = new Map(),
    owners = new Map()
  for (const [i, step] of s.steps.entries()) {
    const { op, doc, side, from, actor, data, indices, at, since, expect, same } = step
    result.step = i + 1
    result.operation = step
    if (actor) owners.set(doc, side ? reader : owners.get(from) || writer)
    const adapter = owners.get(doc)
    const send = (op, fields = {}) => adapter.send({ op, doc, ...fields })
    let value
    switch (op) {
      case "create":
      case "fork":
      case "merge":
      case "edit":
        await send(op, {
          ...(actor && { actor }),
          ...(from && { from }),
          ...(step.do && { do: step.do }),
        })
        break
      case "load":
        await send(op, {
          actor,
          data: step.file ? readUpstreamBinary(step.file, step.sha256) : bindings.get(data),
        })
        break
      case "rejectLoad":
        try {
          const payload = step.file ? readUpstreamBinary(step.file, step.sha256) : step.hex
          await send("load", { actor, data: payload })
          throw new Difference(doc, "load rejection", "accepted")
        } catch (e) {
          if (!(e instanceof Rejection)) throw e
        }
        break
      case "save":
        value = await send(op)
        break
      case "changes":
        value = await send(op, { since: since ? bindings.get(since).heads : [] })
        if (step.count !== undefined) compare(step.count, value.length, step.as + "/count")
        break
      case "apply": {
        const batch = bindings.get(data)
        const selected = indices ? indices.map((i) => batch[i]) : batch
        if (selected.includes(undefined))
          throw new Difference(data, "requested indices " + indices, batch.length + " changes")
        await send(op, { data: selected })
        break
      }
      case "check":
        value = await send("inspect", at ? { at: bindings.get(at).heads } : {})
        result.observations[step.as] = value
        checkHistory(value)
        if (same) {
          const prior = bindings.get(same)
          if (s.requires.includes("conflict-values@1") && !s.requires.includes("conflicts@1")) {
            compare(prior.state, value.state, step.as + "/state")
            compare(prior.objects, value.objects, step.as + "/objects")
            compare(extractConflictValues(prior), extractConflictValues(value), step.as + "/conflictValues")
            compare(prior.heads, value.heads, step.as + "/heads")
            compare(prior.graph, value.graph, step.as + "/graph")
          } else {
            compare(prior, value, step.as)
          }
        }
        for (const [key, x] of Object.entries(expect || {})) {
          if (key === "conflictValues") {
            const expected = extractConflictValues({ conflictValues: x })
            compare(expected, extractConflictValues(value), step.as + "/conflictValues")
            continue
          }
          const actual =
            key === "headCount"
              ? value.heads.length
              : key === "changeCount"
                ? Object.keys(value.graph).length
                : value[key]
          compare(x, actual, step.as + "/" + key)
        }
        break
    }
    if (step.as) bindings.set(step.as, value)
  }
}

// An entry for an exact build wins. Otherwise builds of the same implementation share its entry.
// The most specific entry applies: the exact builds, then one build with the other side's
// family, then both families. null states that a build does not have its family's failure.
function knownFailure(s, pair, pool) {
  const families = pair.map((k) => pool.get(k).family ?? k)
  const [w, r] = pair
  const [fw, fr] = families
  const oneBuild = pair.length === 2 ? [w + "->" + fr, fw + "->" + r] : []
  for (const keys of [[pair.join("->")], oneBuild, [families.join("->")]]) {
    const found = keys.filter((k) => Object.hasOwn(s.xfail ?? {}, k))
    if (!found.length) continue
    if (!isDeepStrictEqual(s.xfail[found[0]], s.xfail[found.at(-1)]))
      throw Error(s.id + ": xfail " + found.join(" and ") + " disagree. Add " + pair.join("->"))
    return s.xfail[found[0]]
  }
}

// Why a failed expectation is required. An implementer needs to know whether the specification
// says so or one version happened to do it. Checks may override the scenario's basis.
function requirement(s, result, error, work) {
  if (error.basis) return { basis: error.basis, source: error.source }
  if (error.path?.startsWith("oracle/")) return { basis: "reference", source: result.oracle }
  // Importing a fixture must match its pinned observation. Later edits and reloads must preserve it.
  if (work !== execute)
    return {
      basis: error.path?.includes("/post-edit/") ? "invariant" : "reference",
      source: "fixtures/" + s.id + ".json",
    }
  const { basis = s.basis, source = s.source } = result.operation ?? {}
  return { basis, source }
}

export async function evaluate(s, pair, pool, work = execute) {
  const result = {
    id: s.id,
    seed: s.seed,
    adapters: pair,
    versions: pair.map((k) => pool.get(k).version),
    observations: {},
  }
  const xfail = knownFailure(s, pair, pool)
  if (s.skip) return { ...result, status: "skipped", reason: s.skip }
  try {
    const participants = [...new Set(pair.map((k) => pool.get(k)))]
    for (const adapter of participants) {
      const info = await adapter.hello()
      const missing = s.requires.filter((c) => !info.capabilities.includes(c))
      if (missing.length) return { ...result, status: "unsupported", reason: missing.join(", ") }
      await adapter.send({ op: "reset" })
    }
    await work(s, pool.get(pair[0]), pool.get(pair.at(-1)), result)
    delete result.step
    delete result.operation
    if (xfail && !xfail.path?.startsWith("oracle/"))
      return { ...result, status: "failed", reason: "unexpected pass: " + xfail.reason }
    result.status = "passed"
  } catch (e) {
    result.status =
      e instanceof Difference || e instanceof Rejection ? "failed" : "infrastructure-error"
    if (
      xfail &&
      ((e instanceof Difference && xfail.path && e.path === xfail.path) ||
        (e instanceof Rejection &&
          xfail.reject &&
          result.step === xfail.step &&
          e.message.includes(xfail.reject)))
    ) {
      result.status = "expected-failure"
      result.reason = xfail.reason
      if (xfail.issue) result.issue = xfail.issue
    }
    if (e instanceof Rejection) {
      result.expected = "operation accepted"
      result.actual = e.message
    }
    result.error = e.message
    if (e instanceof Difference) Object.assign(result, e)
    if (result.status !== "infrastructure-error")
      Object.assign(result, requirement(s, result, e, work))
  }
  return result
}

// Shared oracle-aware evaluation used by run/interop/replay/generate and shrink.
export async function evaluateWithOracle(s, pair, pool, { oracle, oracleResult, work } = {}) {
  const r = await evaluate(s, pair, pool, work)
  if (!oracle) return r
  const matrix = s.category === "interop"
  const ref = oracleResult || (await evaluate(s, matrix ? [oracle, oracle] : [oracle], pool, work))
  if (r.status !== "passed") return r
  r.oracle = oracle + "@" + pool.get(oracle).version
  if (ref.status !== "passed") {
    r.status = "infrastructure-error"
    r.error = "oracle " + oracle + " did not pass (" + ref.status + ")"
    return r
  }
  const oracleCaps = (await pool.get(oracle).hello()).capabilities
  const candidateCaps = await Promise.all(
    pair.map(async (k) => (await pool.get(k).hello()).capabilities),
  )
  const compareConflicts =
    oracleCaps.includes("conflicts@1") && candidateCaps.every((c) => c.includes("conflicts@1"))
  const hasConflictValues = (caps) =>
    caps.includes("conflict-values@1") || caps.includes("conflicts@1")
  const compareConflictValues =
    hasConflictValues(oracleCaps) && candidateCaps.every(hasConflictValues)
  try {
    compareWithOracle(ref.observations, r.observations, {
      compareConflicts,
      compareConflictValues,
    })
    const xfail = knownFailure(s, pair, pool)
    if (xfail?.path?.startsWith("oracle/")) {
      r.status = "failed"
      r.reason = "unexpected pass: " + xfail.reason
    }
  } catch (e) {
    if (e instanceof Difference) {
      const xfail = knownFailure(s, pair, pool)
      if (xfail && xfail.path && e.path === xfail.path) {
        r.status = "expected-failure"
        r.reason = xfail.reason
        if (xfail.issue) r.issue = xfail.issue
      } else {
        r.status = "failed"
      }
      r.error = e.message
      Object.assign(r, e, requirement(s, r, e, work))
    } else if (e instanceof InconclusiveError) {
      r.status = "infrastructure-error"
      r.error = e.message
    } else {
      throw e
    }
  }
  return r
}
