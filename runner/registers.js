import { createHash, randomInt } from "node:crypto"
import { readManifest } from "./schema.js"
import { compare, Difference, extractConflictValues } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { verifyObservation } from "./exchange.js"
import { registerVectors } from "./register-vectors.js"

function profile(caps) {
  if (caps.includes("register-root-bool@1")) return "register"
  if (["core@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
}

export function checkObservation(prefix, actual) {
  // Optional value-only evidence cannot stand in for either equal-valued ID.
  if (Object.hasOwn(actual, "conflictValues")) {
    compare(extractConflictValues(prefix.observation), actual.conflictValues, "$/conflictValues")
    const { conflictValues, ...rest } = actual
    actual = rest
  }
  verifyObservation(prefix.observation, actual)
}

// The only unordered pair is L and R. Never sort across their base or resolution.
export function checkRegisterBatch(expected, actual) {
  if (expected.length >= 3 && actual[1] === expected[2] && actual[2] === expected[1]) {
    actual = [actual[0], actual[2], actual[1], ...actual.slice(3)]
  }
  compare(expected, actual, "$/changes")
}

// Author once, then deliver that actual change into a fresh process with the
// siblings in reverse order. No reference handle participates in two routes.
export async function registerRoute(peers, vector, first, writer, reader, session = withExchangePeer) {
  const { base, joined, resolved } = vector
  const second = first === "left" ? "right" : "left"
  const result = { id: vector.id, first, writer, reader }
  let stage
  async function run(role, order, delta) {
    const at = step => { stage = `${role}:${step}` }
    at("open")
    return session(peers[role], async ({ capabilities, call }) => {
      const required = role === "candidate" ? peers.profile : "core"
      compare(required, profile(capabilities), "$/profile")
      const send = (op, fields = {}) => call({ op, doc: "a", ...fields })
      const changes = since => send("changes", { since })
      async function inspect(prefix) {
        checkObservation(prefix, await send("inspect"))
        checkRegisterBatch(prefix.batch, await changes([]))
      }
      async function deliver(prefix, chunk) {
        compare(null, await send("apply", { data: [chunk] }))
        await inspect(prefix)
      }
      at("create")
      compare(null, await call({ op: "reset" }))
      compare(null, await send("create", { actor: delta ? "ffff" : vector.actor }))
      at("base")
      await deliver(base, base.batch[0])
      at(order[0])
      await deliver(vector[order[0]], vector[order[0]].batch[1])
      at("join")
      await deliver(joined, vector[order[1]].batch[1])
      at("sibling-exports")
      for (const [known, missing] of [["left", "right"], ["right", "left"]]) {
        compare([vector[missing].batch[1]], await changes(vector[known].observation.heads))
      }
      if (delta) {
        at("return")
        await deliver(resolved, delta)
      } else {
        at("resolve")
        compare(null, await send("edit", { do: vector.resolve }))
        await inspect(resolved)
      }
      at("resolution-export")
      const exported = await changes(joined.observation.heads)
      compare(resolved.batch.slice(3), exported)
      at("exit")
      return exported[0]
    })
  }
  try {
    const delta = await run(writer, [first, second])
    await run(reader, [second, first], delta)
    return { ...result, status: "passed", delta }
  } catch (e) {
    const status = e instanceof Difference || e.status === "failed" ? "failed" : "infrastructure-error"
    return { ...result, status, stage, error: e.message.slice(0, 512) }
  }
}

export function registers(name, adapter, seed) {
  return registerSuite({ suite: "registers", vectors: registerVectors, route: registerRoute, profile }, name, adapter, seed)
}

export async function registerSuite({ suite, vectors, route, profile, variants = ["left", "right"] }, name, adapter, seed = randomInt(2 ** 31)) {
  const report = { format: 1, suite, scope: "scheduled-inputs-only", adapter: name,
    version: adapter.version, seed, results: [] }
  try {
    const { rust, javascript } = readManifest().refs
    const evidence = report.evidence = { rust: rust.revision, javascript: javascript.revision, vectors: vectors(seed) }
    report.evidenceSha256 = createHash("sha256").update(JSON.stringify(evidence)).digest("hex")
    report.capabilities = await withExchangePeer(adapter, peer => peer.capabilities)
    const peers = { rust, javascript, candidate: adapter, profile: profile(report.capabilities) }
    if (!peers.profile) return { ...report, status: "unsupported" }
    const references = ["rust", "javascript"]
    for (const role of references) {
      try {
        const caps = await withExchangePeer(peers[role], peer => peer.capabilities)
        if (profile(caps) !== "core") throw Error("reference lacks required capabilities for " + suite)
      } catch (e) {
        return { ...report, status: "infrastructure-error", error: role + " reference unavailable: " + e.message }
      }
    }
    report.scheduled = evidence.vectors.length * variants.length * references.length * 2
    for (const vector of evidence.vectors) for (const first of variants) {
      for (const role of references) for (const [writer, reader] of [["candidate", role], [role, "candidate"]]) {
        const result = await route(peers, vector, first, writer, reader)
        report.results.push(result)
        if (result.status === "infrastructure-error") return { ...report, status: result.status }
      }
    }
    report.passed = report.results.filter(r => r.status === "passed").length
    report.status = report.passed === report.scheduled && report.scheduled > 0 ? "passed" : "failed"
    return report
  } catch (e) {
    return { ...report, status: e.status === "failed" ? "failed" : "infrastructure-error", error: e.message.slice(0, 512) }
  }
}
