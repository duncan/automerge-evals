import { isDeepStrictEqual } from "node:util"
import { Rejection } from "./adapter.js"

export class Difference extends Error {
  constructor(path, expected, actual) {
    super("difference at " + path)
    Object.assign(this, { path, expected, actual })
  }
}
export function compare(expected, actual, path = "$") {
  if (isDeepStrictEqual(expected, actual)) return
  if (
    expected &&
    actual &&
    typeof expected === "object" &&
    typeof actual === "object" &&
    Array.isArray(expected) === Array.isArray(actual)
  ) {
    for (const k of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      if (!Object.hasOwn(expected, k) || !Object.hasOwn(actual, k))
        throw new Difference(path + "/" + k, expected, actual)
      compare(expected[k], actual[k], path + "/" + k)
    }
  }
  throw new Difference(path, expected, actual)
}

// In a complete history, tips are precisely the changes no other change depends on.
export function checkHistory({ heads, graph }) {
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
        await send(op, { actor, data: bindings.get(data) })
        break
      case "rejectLoad":
        try {
          await send("load", { actor, data: step.hex })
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
        if (same) compare(bindings.get(same), value, step.as)
        for (const [key, x] of Object.entries(expect || {})) {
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

export async function evaluate(s, pair, pool, work = execute) {
  const result = {
    id: s.id,
    seed: s.seed,
    adapters: pair,
    versions: pair.map((k) => pool.get(k).version),
    observations: {},
  }
  const xfail = s.xfail?.[pair.join("->")]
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
    if (xfail) return { ...result, status: "failed", reason: "unexpected pass: " + xfail.reason }
    result.status = "passed"
  } catch (e) {
    result.status =
      e instanceof Difference || e instanceof Rejection ? "failed" : "infrastructure-error"
    if (xfail && e instanceof Difference && e.path === xfail.path) {
      result.status = "expected-failure"
      result.reason = xfail.reason
    }
    if (e instanceof Rejection) {
      result.expected = "operation accepted"
      result.actual = e.message
    }
    result.error = e.message
    if (e instanceof Difference) Object.assign(result, e)
  }
  return result
}
