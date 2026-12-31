import { createHash, randomInt } from "node:crypto"
import { readManifest } from "./schema.js"
import { compare, Difference } from "./evaluate.js"
import { checkReference } from "./fixtures.js"
import { reconstructDocument } from "./read-reconstruction.js"
import { withExchangePeer } from "./exchange-peer.js"
import { exchangeVectors } from "./exchange-vectors.js"

const routes = ["document", "batch"].flatMap(h => ["document", "batch"].flatMap(s =>
  ["document", "batch"].map(j => [h, s, j])))
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const failure = message => Object.assign(Error(message), { status: "failed" })

function profile(caps) {
  if (caps.includes("exchange-root-bool@1")) return "exchange"
  if (["core@1", "binary@1", "changes@1"].every(c => caps.includes(c))) return "core"
}

// Candidate capability absence is not a broken installation. Once eligible,
// require both pinned peers to identify themselves before scoring any route.
export async function probeReferences({ rust, javascript }) {
  for (const [role, adapter] of Object.entries({ rust, javascript })) {
    try {
      const caps = await withExchangePeer(adapter, peer => peer.capabilities)
      if (profile(caps) !== "core") throw Error("expected core, binary and changes")
    } catch (error) {
      throw Object.assign(Error(`${role} reference unavailable: ${error.message}`), { status: "infrastructure-error" })
    }
  }
}

// This gate compares absolute identities, never normalized actor-local names.
export function verifyObservation(expected, actual) {
  const fields = { ...expected }
  for (const name of ["conflictValues", "marks", "spans"]) if (Object.hasOwn(actual, name)) fields[name] = {}
  if (Object.hasOwn(actual, "metadata")) {
    fields.metadata = Object.fromEntries(Object.keys(expected.graph).map(hash => [hash, { time: "0" }]))
  }
  compare(fields, actual)
}

export function verifySave(prefix, document) {
  // Bound retained evidence independently of the general reader's limits.
  if (typeof document !== "string" || document.length > 8192) throw failure("expected a small document")
  let decoded
  try { decoded = reconstructDocument(document) } catch (e) {
    if (!["invalid", "unsupported"].includes(e.kind)) throw e
    throw failure(`document ${e.kind}`)
  }
  compare({ observation: prefix.observation, trace: prefix.trace }, decoded)
}

// The expected prefix is never a source of delivery bytes after the initial fixture.
export async function exchangeRoute(peers, vector, route, session = withExchangePeer) {
  const { transactions, prefixes } = vector
  const [h, s, j, r] = prefixes
  const saves = {}, steps = []
  const callbacks = []
  let stage = "open", stopped = false
  function at(label) {
    if (stopped) throw failure("route aborted")
    stage = label
    steps.push(label)
  }
  async function open(role, actor, carrier, input, prefix, work, source) {
    const label = source ? `${role}:reopen:${source}` : role
    at(label + ":open")
    async function visit({ call, capabilities }) {
      const required = role === "candidate" ? peers.profile : "core"
      if (!profile(capabilities) || (required && profile(capabilities) !== required)) throw failure("capability changed")
      const send = (op, extra = {}) => call({ op, doc: "a", ...extra })
      async function mutate(op, extra) { compare(null, await send(op, extra)) }
      async function inspect(expected) { verifyObservation(expected.observation, await send("inspect")) }
      async function capture(label, expected, previous) {
        at(label + ":inspect")
        await inspect(expected)
        at(label + ":batch")
        const batch = await send("changes", { since: [] })
        compare(expected.batch, batch)
        at(label + ":delta")
        const delta = await send("changes", { since: previous.observation.heads })
        compare(expected.batch.slice(-1), delta)
        at(label + ":save")
        const document = await send("save")
        verifySave(expected, document)
        saves[label] = document
        return { document, batch, delta }
      }
      async function edit(index) {
        at(role + ":edit")
        const actions = transactions[index].sets.map(([key, v]) => ["put", [key], v === null ? { null: null } : { bool: v }])
        await mutate("edit", { do: actions })
        return capture(role + ":edit", prefixes[index], prefixes[index - 1])
      }
      at(label + ":" + carrier)
      compare(null, await call({ op: "reset" }))
      if (carrier === "document") await mutate("load", { actor, data: input.document })
      else {
        await mutate("create", { actor })
        await mutate("apply", { data: input.batch })
      }
      at(label + ":import")
      await inspect(prefix)
      compare(prefix.batch, await send("changes", { since: [] }))
      await work({ edit, capture, apply: data => mutate("apply", { data }) })
      at(label + ":exit")
    }
    return session(peers[role], peer => {
      const pending = visit(peer)
      callbacks.push(pending)
      return pending
    }).catch(error => {
      if (error.op && !error.session) error.session = label
      throw error
    })
  }
  try {
    await open("candidate", transactions[1].actor, route[0], h, h, async candidate => {
      const S = await candidate.edit(1)
      await open("javascript", transactions[2].actor, route[1], S, s, async js => {
        const J = await js.edit(2)
        at("candidate:apply-J")
        await candidate.apply(J.delta)
        const returnedJ = await candidate.capture("candidate:J", j, s)
        await open("rust", transactions[3].actor, route[2], returnedJ, j, async rust => {
          const R = await rust.edit(3)
          for (const [name, peer] of [["candidate", candidate], ["javascript", js]]) {
            at(name + ":apply-R")
            await peer.apply(R.delta)
            await peer.capture(name + ":R", r, j)
          }
        })
      })
    })
    for (const [source, expected] of [["candidate:edit", s], ["candidate:J", j], ["javascript:edit", j], ["rust:edit", r]]) {
      await open("candidate", "ffff", "document", { document: saves[source] }, expected, async () => {}, source)
    }
    // Self-reopen and semantic reconstruction can both miss encodings that
    // released peers reject (e.g. consecutive equal values in a literal run).
    for (const [source, expected] of [["candidate:edit", s], ["candidate:J", j], ["candidate:R", r]]) {
      await open("rust", "ffff", "document", { document: saves[source] }, expected, async () => {}, source)
    }
    return { status: "passed", steps, saves }
  } catch (e) {
    const status = e instanceof Difference ? "failed" : e.status === "failed" ? "failed" : "infrastructure-error"
    // A parent process can die while its callback awaits a different peer.
    // Stop scheduling and drain outstanding work before starting another route.
    stopped = true
    const outcome = { status, stage, session: e.session, steps: [...steps], saves: { ...saves }, error: e.message.slice(0, 512) }
    await Promise.allSettled(callbacks)
    return outcome
  }
}

export async function exchange(name, adapter, seed = randomInt(2 ** 31)) {
  const report = { format: 1, suite: "exchange", scope: "scheduled-inputs-only", adapter: name,
    version: adapter.version, seed, results: [] }
  try {
    const { rust, javascript } = readManifest().refs
    checkReference(rust)
    const peers = { candidate: adapter, javascript, rust }
    const evidence = report.evidence = { rust: rust.revision, javascript: javascript.revision, vectors: exchangeVectors(seed) }
    report.evidenceSha256 = digest(evidence)
    report.capabilities = await withExchangePeer(adapter, async peer => peer.capabilities)
    peers.profile = profile(report.capabilities)
    if (!peers.profile) return { ...report, status: "unsupported" }
    await probeReferences(peers)
    for (const vector of evidence.vectors) for (const route of routes) {
      const outcome = await exchangeRoute(peers, vector, route)
      report.results.push({ id: vector.id, route, ...outcome })
      if (outcome.status === "infrastructure-error") return { ...report, status: outcome.status }
    }
    report.passed = report.results.filter(r => r.status === "passed").length
    report.scheduled = evidence.vectors.length * routes.length
    report.status = report.passed === report.scheduled && report.scheduled > 0 ? "passed" : "failed"
    return report
  } catch (e) {
    return { ...report, status: e.status === "failed" ? "failed" : "infrastructure-error", error: e.message.slice(0, 512) }
  }
}
