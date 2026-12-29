import { isDeepStrictEqual } from "node:util"
import { Crash, Rejection } from "./adapter.js"
import { comparePatched } from "./patches.js"
import { readUpstreamBinary } from "./schema.js"

export class Difference extends Error {
  constructor(path, expected, actual) {
    super("difference at " + path)
    Object.assign(this, { path, expected, actual })
  }
}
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
function verifyHistory({ heads, graph, actors }) {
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
  changeNames({ graph, actors })
}

function ancestors(graph) {
  const found = new Map()
  function reach(u) {
    if (found.has(u)) return found.get(u)
    const set = new Set()
    found.set(u, set)
    for (const v of graph[u]) {
      set.add(v)
      for (const a of reach(v)) set.add(a)
    }
    return set
  }
  for (const u of Object.keys(graph)) reach(u)
  return found
}

// Name each change by its actor and its place among that actor's changes, such as 2@aa. Unlike
// hashes, these names agree between independent executions of the same scenario.
export function changeNames({ graph, actors }) {
  compare(Object.keys(graph).sort(), Object.keys(actors).sort(), "actors")
  const before = ancestors(graph)
  const names = new Map()
  for (const [hash, actor] of Object.entries(actors)) {
    const seq = 1 + [...before.get(hash)].filter((h) => actors[h] === actor).length
    names.set(hash, seq + "@" + actor)
  }
  // An actor's changes form a chain, so no two share a place.
  if (new Set(names.values()).size !== names.size)
    throw new Difference("actors", "each actor's changes in sequence", Object.fromEntries(names))
  return names
}

// The causal order in terms of change names. Releases differ in whether they record dependencies
// that others already imply, so drop those.
export function causalOrder(observation) {
  const { graph } = observation
  const names = changeNames(observation)
  const before = ancestors(graph)
  return Object.fromEntries(
    Object.entries(graph).map(([hash, deps]) => [
      names.get(hash),
      deps.filter((v) => !deps.some((w) => before.get(w).has(v))).map((v) => names.get(v)).sort(),
    ]),
  )
}

const mapValues = (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]))
const isNull = (v) => Object.hasOwn(v, "null")

// Implementations may split a run of equally marked text, or report a removed mark as null.
// Neither changes the document, so settle on the fewest runs and no null marks.
export function canonicalMarks(marks) {
  const out = []
  const order = (a, b) => a.start - b.start || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  for (const mark of marks.filter((m) => !isNull(m.value) && m.start < m.end).sort(order)) {
    const last = out.findLast((m) => m.name === mark.name)
    if (last?.end === mark.start && canonicalJson(last.value) === canonicalJson(mark.value))
      last.end = mark.end
    else out.push({ ...mark })
  }
  return out
}
export function canonicalSpans(spans) {
  const out = []
  for (const span of spans) {
    if (span.block) {
      out.push(span)
      continue
    }
    const marks = Object.fromEntries(Object.entries(span.marks ?? {}).filter(([, v]) => !isNull(v)))
    const last = out.at(-1)
    if (last && !last.block && canonicalJson(last.marks ?? {}) === canonicalJson(marks))
      last.text += span.text
    else out.push({ text: span.text, ...(Object.keys(marks).length && { marks }) })
  }
  return out
}

// Marks and spans matter only to scenarios that require them. Then they are always present.
export function relevant(s, observation) {
  const { marks = {}, spans = {}, metadata = {}, ...rest } = observation
  const nonEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v.length))
  if (s.requires.includes("marks@1")) rest.marks = nonEmpty(mapValues(marks, canonicalMarks))
  if (s.requires.includes("spans@1")) rest.spans = mapValues(spans, canonicalSpans)
  if (s.requires.includes("metadata@1") || s.requires.includes("authors@1")) {
    // Hashes differ between executions, so key by change name.
    const names = changeNames(observation)
    compare([...names.keys()].sort(), Object.keys(metadata).sort(), "metadata")
    rest.metadata = Object.fromEntries(Object.entries(metadata).map(([hash, about]) => [names.get(hash), about]))
  }
  return rest
}

// Read a document in the form that every comparison uses. An adapter's capabilities, not the shape of
// its reply, decide how it describes conflicts: by operation ID, by value alone or not at all.
export async function inspect(s, adapter, doc, fields = {}) {
  const { capabilities } = await adapter.hello()
  const { conflicts, conflictValues, ...value } = relevant(s, await adapter.send({ op: "inspect", doc, ...fields }))
  if (capabilities.includes("conflicts@1")) value.conflicts = conflicts
  else if (capabilities.includes("conflict-values@1"))
    value.conflictValues = extractConflictValues({ conflicts, conflictValues })
  return value
}

// Describe the conflicts of two observations in the most detailed form that both have.
function alignConflicts(...pair) {
  if (pair.every((o) => o.conflicts)) return pair
  const known = pair.every((o) => o.conflicts || o.conflictValues)
  return pair.map(({ conflicts, conflictValues, ...rest }) =>
    known ? { ...rest, conflictValues: extractConflictValues({ conflicts, conflictValues }) } : rest,
  )
}
export function compareObservations(expected, actual, path) {
  compare(...alignConflicts(expected, actual), path)
}
// Compare what the two documents contain, whatever their histories.
export function compareContents(expected, actual, path) {
  const [e, a] = alignConflicts(expected, actual)
  for (const key of ["state", "objects", "marks", "spans", "conflicts", "conflictValues"])
    compare(e[key], a[key], path + "/" + key)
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
export function compareWithOracle(oracleObs, candidateObs) {
  const keys = new Set([...Object.keys(oracleObs), ...Object.keys(candidateObs)])
  for (const as of keys) {
    if (!Object.hasOwn(oracleObs, as) || !Object.hasOwn(candidateObs, as))
      throw new Difference("oracle/" + as, Object.keys(oracleObs), Object.keys(candidateObs))
    const o = oracleObs[as],
      c = candidateObs[as]
    compareContents(o, c, "oracle/" + as)
    compare(o.heads.length, c.heads.length, "oracle/" + as + "/headCount")
    compare(
      Object.keys(o.graph).length,
      Object.keys(c.graph).length,
      "oracle/" + as + "/changeCount",
    )
    compare(causalOrder(o), causalOrder(c), "oracle/" + as + "/graph")
    compare(o.metadata, c.metadata, "oracle/" + as + "/metadata")
  }
}

// The bytes of one saved piece, or of several joined as an append-only file would hold them. A send or
// saveIncremental with nothing to give binds null. drop leaves out the last bytes, like a write cut short.
function pieces(bindings, { data, drop = 0 }) {
  const bytes = [data].flat().map((name) => bindings.get(name) ?? "").join("")
  if (drop * 2 >= bytes.length) throw new Difference([data].flat().join("+"), "more than " + drop + " bytes", bytes.length / 2)
  return bytes.slice(0, bytes.length - drop * 2)
}

// Far more rounds than any connection needs. Reaching it means that the two sides never settle.
const ROUNDS = 100

export async function execute(s, writer, reader, result, relay) {
  const bindings = new Map(),
    owners = new Map(),
    // What the positions in each document's text count.
    units = new Map(),
    byteCursors = new Set(),
    roles = { reader, relay }
  for (const [i, step] of s.steps.entries()) {
    const { op, doc, side, from, actor, data, indices, at, since, expect, same, path, peer } = step
    result.step = i + 1
    result.operation = step
    if (actor) {
      owners.set(doc, side ? roles[side] : owners.get(from) || writer)
      units.set(doc, step.unit ?? units.get(from) ?? "scalar")
    }
    const { author, unit, allowMissing, message, time, readOnly } = step
    const given = (fields) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
    const adapter = owners.get(doc)
    const send = (op, fields = {}) => adapter.send({ op, doc, ...fields })
    const then = at ? { at: bindings.get(at).heads } : {}
    let value
    // The step must be refused. A crash still fails.
    const refused = async (what, op, fields) => {
      try {
        await send(op, fields)
      } catch (e) {
        if (e instanceof Rejection) return
        throw e
      }
      throw new Difference(doc, what + " rejection", "accepted")
    }
    // Make a change that reports its own patches, if the step names what the document held before.
    const change = async (fields) => {
      const reported = await send(op, { ...fields, ...(step.patches && { patches: true }) })
      if (step.patches)
        comparePatched(reported, bindings.get(step.patches), await inspect(s, adapter, doc), step.patches + "/patched", units.get(doc))
    }
    switch (op) {
      case "create":
      case "fork":
        await send(op, { actor, ...given({ from, author, unit }) })
        break
      case "edit":
        if (step.rejects) await refused(op, op, { do: step.do, ...then })
        else await change({ do: step.do, ...given({ message, time }), ...then })
        break
      case "merge":
        await change({ from })
        break
      case "load":
      case "rescue": {
        const fields = {
          actor,
          data: step.file ? readUpstreamBinary(step.file, step.sha256) : pieces(bindings, step),
          ...given({ author, unit, allowMissing }),
        }
        if (step.rejects) await refused(op, op, fields)
        else await send(op, fields)
        break
      }
      case "saveIncremental":
        value = await send(op, since && { since: bindings.get(since).heads })
        if (step.quiet !== undefined) compare(step.quiet, value === null, step.as + "/quiet")
        break
      case "loadIncremental":
        if (step.rejects) {
          await refused(op, op, { data: step.hex })
          break
        }
        // Null means that there was nothing new to save.
        if (Array.isArray(data) || bindings.get(data) !== null) await change({ data: pieces(bindings, step) })
        break
      case "diff": {
        const [before, after] = [bindings.get(step.before), bindings.get(step.after)]
        value = await send(op, { before: before.heads, after: after.heads })
        comparePatched(value, before, after, step.as, units.get(doc))
        break
      }
      case "rejectLoad":
        await refused("load", "load", {
          actor,
          data: step.file ? readUpstreamBinary(step.file, step.sha256) : (step.hex ?? pieces(bindings, step)),
        })
        break
      case "save":
        value = await send(op)
        if (same) compare(true, value === bindings.get(same), step.as + "/same")
        break
      case "changes":
        value = await send(op, { since: since ? bindings.get(since).heads : [] })
        if (step.count !== undefined) compare(step.count, value.length, step.as + "/count")
        break
      case "apply": {
        if (step.rejects) {
          await refused(op, op, { data: step.hex })
          break
        }
        if (step.hex) {
          await change({ data: step.hex })
          break
        }
        const batch = bindings.get(data)
        const selected = indices ? indices.map((i) => batch[i]) : batch
        if (selected.includes(undefined))
          throw new Difference(data, "requested indices " + indices, batch.length + " changes")
        await change({ data: selected })
        break
      }
      case "cursor":
        value = await send(op, { path, index: step.index, ...given({ move: step.move, bytes: step.bytes }), ...then })
        if (step.bytes) byteCursors.add(step.as)
        if (expect) compare(expect, value, step.as)
        break
      case "elements":
        value = await send(op, { path, ...then })
        if (same) compare(bindings.get(same), value, step.as)
        if (expect) compare(expect, value, step.as)
        break
      case "position": {
        const [ids, index] = step.element ?? []
        const cursor = step.hex ?? bindings.get(step.cursor)
        const target = ids
          ? { element: bindings.get(ids)[index] }
          : { [step.hex || byteCursors.has(step.cursor) ? "bytes" : "cursor"]: cursor }
        if (ids && !target.element)
          throw new Difference(ids, "an element at " + index, bindings.get(ids).length + " elements")
        if (step.rejects) {
          await refused(op, op, { path, ...target, ...then })
          break
        }
        value = await send(op, { path, ...target, ...then })
        compare(expect, value, step.as)
        break
      }
      case "connect":
        await send(op, { peer, ...given({ state: step.state && bindings.get(step.state), readOnly }) })
        break
      case "setReadOnly":
        await send(op, { peer, value: step.value })
        break
      case "send":
        value = await send(op, { peer })
        if (step.quiet !== undefined) compare(step.quiet, value === null, step.as + "/quiet")
        if (step.smallerThan)
          compare(true, (value ?? "").length < (bindings.get(step.smallerThan) ?? "").length, step.as + "/smallerThan")
        break
      case "receive":
        if (step.hex) await change({ peer, data: step.hex })
        // Null means that the other side had nothing to send.
        else if (bindings.get(data) !== null) await change({ peer, data: bindings.get(data) })
        break
      case "saveSync":
        value = await send(op, { peer })
        break
      case "sync": {
        // Both sides send at once, so their messages cross, until neither has more to say.
        const ends = [[doc, peer], [peer, doc]]
        const ask = ([doc, peer], op, fields) => owners.get(doc).send({ op, doc, peer, ...fields })
        for (let round = 1; ; round++) {
          const messages = [await ask(ends[0], "send"), await ask(ends[1], "send")]
          if (messages.every((m) => m === null)) break
          if (round === ROUNDS)
            throw new Difference(doc + "-" + peer + "/sync", "quiet within " + ROUNDS + " rounds", "still sending")
          for (const [i, data] of messages.entries())
            if (data !== null) await ask(ends[1 - i], "receive", { data })
        }
        break
      }
      case "check":
        value = await inspect(s, adapter, doc, then)
        result.observations[step.as] = value
        checkHistory(value)
        if (same) compareObservations(bindings.get(same), value, step.as)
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

// Turn a failure into an expected one if it is the known one: the same wrong value in the same place,
// or the same rejection of the same step. Anything else could be a new bug behind the old one.
function excuse(result, xfail, error) {
  const same =
    error instanceof Rejection
      ? xfail.reject && result.step === xfail.step && error.message.includes(xfail.reject)
      : error instanceof Difference && xfail.path === error.path
  if (!same) return
  if (error instanceof Difference && !isDeepStrictEqual(xfail.actual, error.actual)) {
    const [was, is] = [xfail.actual, error.actual].map((v) => JSON.stringify(v))
    result.reason = "known failure changed from " + was + " to " + is + ": " + xfail.reason
    return
  }
  result.status = "expected-failure"
  result.reason = xfail.reason
  if (xfail.issue) result.issue = xfail.issue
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
    const relay = pair.length === 3 ? pool.get(pair[1]) : undefined
    await work(s, pool.get(pair[0]), pool.get(pair.at(-1)), result, relay)
    delete result.step
    delete result.operation
    if (xfail && !xfail.path?.startsWith("oracle/"))
      return { ...result, status: "failed", reason: "unexpected pass: " + xfail.reason }
    result.status = "passed"
  } catch (e) {
    result.status =
      e instanceof Difference || e instanceof Rejection ? "failed" : "infrastructure-error"
    if (xfail) excuse(result, xfail, e)
    if (e instanceof Rejection) {
      result.expected = "operation accepted"
      result.actual = e.message
    }
    result.error = e.message
    if (e instanceof Crash) result.crash = e.signature
    if (e instanceof Difference) Object.assign(result, e)
    if (result.status !== "infrastructure-error")
      Object.assign(result, requirement(s, result, e, work))
  }
  return result
}

// Shared oracle-aware evaluation used by run/interop/replay/generate and shrink.
export async function evaluateWithOracle(s, pair, pool, { oracle, oracleResult } = {}) {
  const r = await evaluate(s, pair, pool)
  if (!oracle) return r
  const matrix = s.category === "interop"
  const ref = oracleResult || (await evaluate(s, matrix ? [oracle, oracle] : [oracle], pool))
  if (r.status !== "passed") return r
  // This pair met the scenario's own expectations where the oracle is known not to.
  if (ref.status === "expected-failure") return r
  r.oracle = oracle + "@" + pool.get(oracle).version
  if (ref.status !== "passed") {
    r.status = "infrastructure-error"
    r.error = "oracle " + oracle + " did not pass (" + ref.status + ")"
    return r
  }
  try {
    compareWithOracle(ref.observations, r.observations)
    const xfail = knownFailure(s, pair, pool)
    if (xfail?.path?.startsWith("oracle/")) {
      r.status = "failed"
      r.reason = "unexpected pass: " + xfail.reason
    }
  } catch (e) {
    if (e instanceof Difference) {
      const xfail = knownFailure(s, pair, pool)
      r.status = "failed"
      if (xfail) excuse(r, xfail, e)
      r.error = e.message
      Object.assign(r, e, requirement(s, r, e, execute))
    } else {
      throw e
    }
  }
  return r
}
