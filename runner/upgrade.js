// Run the two builds against the same contracts, not against one another's observations.
import { isDeepStrictEqual } from "node:util"
import { Adapter } from "./adapter.js"
import { evaluate } from "./evaluate.js"
import { evaluateFixture } from "./fixtures.js"

// A stale xfail is a suite failure but a successful execution. Keep the original result intact.
function outcome(r) {
  if (r.status === "failed" && r.error === undefined && r.reason?.startsWith("unexpected pass: "))
    return "unexpected-pass"
  // A rejection before the first operation is a hello/reset failure, not a scenario result.
  if (r.status === "failed" && r.error && !r.operation) return "infrastructure-error"
  return r.status
}
const passes = (status) => ["passed", "unexpected-pass"].includes(status)
const absent = (status) => ["unsupported", "skipped"].includes(status)
const failure = ({ step, path, actual, error }) => ({ step, path, actual, error })
export const blocks = (transition, to) =>
  to === "failed" || ["regression", "coverage-lost", "changed-failure"].includes(transition)

export function classify(before, after) {
  const from = outcome(before), to = outcome(after)
  if ([from, to].includes("infrastructure-error")) return "infrastructure-error"
  if (absent(to)) return absent(from) ? "not-run" : "coverage-lost"
  if (absent(from)) return "coverage-gained"
  if (passes(to)) return passes(from) ? "still-passing" : "fix"
  if (passes(from)) return "regression"
  if (!isDeepStrictEqual(failure(before), failure(after))) return "changed-failure"
  return to === "expected-failure" ? "known-failure" : "unrecognized-failure"
}

// A review is for a single build pair. Within it there can only be one decision
// per comparison, even if a second entry predicts a different failure.
const key = ({ suite, id, peer }) => JSON.stringify([suite, id, peer?.name ?? peer])
const signatureFields = ["status", "operation", "path", "expected", "actual"]
export function releasePolicy(policy) {
  function require(ok, message) {
    if (!ok) throw Error("invalid accepted regressions: " + message)
  }
  function fields(value, ...names) {
    require(value && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === names.length && names.every((k) => Object.hasOwn(value, k)),
      "expected exactly " + names.join(", "))
  }
  const literal = (v) => typeof v === "string" && /^[^\s*?]+$/.test(v)
  function build(b) {
    fields(b, "name", "version", "revision")
    require(Object.values(b).every(literal), "expected exact build name, version and revision")
  }
  fields(policy, "format", "baseline", "candidate", "accept")
  require(policy.format === 1 && Array.isArray(policy.accept), "expected format 1 and accept array")
  build(policy.baseline)
  build(policy.candidate)
  require(policy.baseline.name !== policy.candidate.name, "expected distinct builds")
  const seen = new Set()
  for (const entry of policy.accept) {
    const paired = ["writer", "reader"].includes(entry?.suite)
    fields(entry, "suite", "id", "signature", "issue", "reason", ...(paired ? ["peer"] : []))
    const { suite, id, signature, issue, reason } = entry
    if (paired) build(entry.peer)
    else require(["scenario", "fixture", "self"].includes(suite), "unknown suite")
    require(literal(id) && /^[a-zA-Z][a-zA-Z0-9._-]*$/.test(id), "expected case id")
    require(typeof issue === "string" && /^https:\/\/[^\s/]+\/\S+$/.test(issue) && URL.canParse(issue),
      "expected tracking issue URL")
    require(typeof reason === "string" && reason.trim(), "expected reason")
    fields(signature, ...signatureFields, ...(suite === "fixture" ? [] : ["step"]))
    require(["failed", "expected-failure"].includes(signature.status) && literal(signature.operation?.op) &&
      typeof signature.path === "string" && signature.path.trim() &&
      (suite === "fixture" || (Number.isSafeInteger(signature.step) && signature.step > 0)),
      "expected exact assertion signature")
    const row = key(entry)
    require(!seen.has(row), "duplicate comparison " + row)
    seen.add(row)
  }
  return (report) => applyPolicy(report, policy)
}

// Keep the strict report usable as-is by downstream tools. Only exact assertion
// differences are eligible, never rejections, transport errors or missing coverage.
function applyPolicy(report, policy) {
  const buildsMatch = isDeepStrictEqual(policy.baseline, report.baseline) &&
    isDeepStrictEqual(policy.candidate, report.candidate)
  const rows = new Map(report.results.map((r) => [key(r), r]))
  const accepted = [], resolved = [], stale = []
  const waived = new Set()
  for (const entry of policy.accept) {
    const row = rows.get(key(entry))
    if (!buildsMatch || (entry.peer && !report.peers.some((p) => isDeepStrictEqual(p, entry.peer))))
      stale.push({ ...entry, cause: "build mismatch" })
    else if (!row) stale.push({ ...entry, cause: "comparison not selected" })
    else if (passes(row.to) && row.transition !== "infrastructure-error") resolved.push(entry)
    else {
      const { status, step, operation, path, expected, actual, error } = row.after
      const signature = { status, operation, path, expected, actual }
      if (step !== undefined) signature.step = step
      if (row.transition === "regression" && error === "difference at " + path &&
          isDeepStrictEqual(entry.signature, signature)) {
        accepted.push(entry)
        waived.add(row)
      } else stale.push({ ...entry, cause: "transition or signature mismatch" })
    }
  }
  const remaining = report.results.some((r) => blocks(r.transition, r.to) && !waived.has(r))
  const exitCode = report.exitCode === 2 ? 2 : stale.length || remaining ? 1 : 0
  return { baseline: policy.baseline, candidate: policy.candidate, accepted, resolved, stale,
    verdict: ["allowed", "blocked", "infrastructure-error"][exitCode], exitCode }
}

// The offline readiness check recomputes the same strict verdict from validated rows.
export function summarizeUpgrade(results) {
  if (!results.length) throw Error("no comparisons")
  const summary = {}
  let exitCode = 0
  for (const { transition, to } of results) {
    summary[transition] = (summary[transition] ?? 0) + 1
    if (transition === "infrastructure-error") exitCode = 2
    else if (blocks(transition, to)) exitCode ||= 1
  }
  if (results.length === summary["not-run"]) exitCode = 2
  return { summary, exitCode }
}

// Pair by construction. A fixture and its source scenario are separate comparisons, as are
// writing to and reading from each fixed peer (even when one side is also the peer).
export async function upgrade(cases, refs, { baseline, candidate, peer = [], manifest }, policy) {
  if (!baseline || !candidate || baseline === candidate)
    throw Error("upgrade requires distinct --baseline NAME and --candidate NAME")
  if (new Set(peer).size !== peer.length) throw Error("duplicate --peer")
  const decide = policy === undefined ? undefined : releasePolicy(policy)
  const names = new Set([baseline, candidate, ...peer])
  for (const name of names) if (!Object.hasOwn(refs, name)) throw Error("unknown adapter " + name)
  const build = (name) => ({ name, version: refs[name].version, revision: refs[name].revision })
  const pool = new Map(), results = []
  async function compare(s, suite, pair, fixed) {
    const run = async (name) => {
      const adapters = pair(name)
      const work = suite === "fixture" ? evaluateFixture : undefined
      const { observations, ...r } = await evaluate(s, adapters, pool, work)
      const command = suite === "fixture" ? "fixtures run" : suite === "scenario" ? "run" : "interop"
      const selection = adapters.length === 1 ? "--adapter " + name : "--pair " + adapters.join(",")
      const file = manifest ? " --manifest " + JSON.stringify(manifest) : ""
      r.reproduce = `./automerge-eval ${command} --id ${s.id} ${selection}${file}`
      return r
    }
    const before = await run(baseline), after = await run(candidate)
    const transition = classify(before, after)
    const from = outcome(before), to = outcome(after)
    results.push({ suite, peer: fixed, id: s.id, transition, from, to, before, after })
  }
  try {
    for (const name of names) pool.set(name, new Adapter(refs[name]))
    for (const s of cases) {
      if (s.category === "interop") {
        await compare(s, "self", (n) => [n, n])
        for (const p of peer) {
          await compare(s, "writer", (n) => [n, p], p)
          await compare(s, "reader", (n) => [p, n], p)
        }
      } else await compare(s, "scenario", (n) => [n])
      if (s.fixture) await compare(s, "fixture", (n) => [n])
    }
  } finally {
    for (const adapter of pool.values()) adapter.stop()
  }
  const { summary, exitCode } = summarizeUpgrade(results)
  const report = { format: 1, baseline: build(baseline), candidate: build(candidate), peers: peer.map(build), summary, results, exitCode }
  if (decide) report.policy = decide(report)
  return report
}

export function renderUpgrade({ baseline, candidate, peers, results, summary, exitCode, policy }) {
  const label = (b) => b.name + "@" + b.version
  const lines = [label(baseline) + " -> " + label(candidate)]
  if (peers.length) lines.push("Fixed peers: " + peers.map(label).join(", "))
  for (const { suite, peer, id, transition, from, to, before, after } of results) {
    if (["still-passing", "not-run"].includes(transition) && from === to && to !== "unexpected-pass") continue
    const role = peer ? suite + " (peer " + peer + ")" : suite
    lines.push(`${transition} ${role} ${id}: ${from} -> ${to}`)
    for (const [side, r] of [["baseline", before], ["candidate", after]]) {
      if (side === "baseline" && transition === "known-failure") continue
      if (r.reason || r.error) lines.push(`  ${side}: ${r.reason ?? r.error}`)
      if (r.path && transition !== "known-failure")
        lines.push(`  ${r.path}: expected ${JSON.stringify(r.expected)}, got ${JSON.stringify(r.actual)}`)
      if (["failed", "infrastructure-error"].includes(r.status) ||
          (side === "candidate" && blocks(transition, to)))
        lines.push("  " + r.reproduce)
    }
  }
  const verdict = results.length === summary["not-run"]
    ? "Nothing ran on either build"
    : ["No blockers", "Upgrade blocked", "Infrastructure error"][exitCode]
  lines.push(JSON.stringify(summary), policy ? "Strict: " + verdict : verdict)
  if (policy) {
    for (const state of ["accepted", "resolved", "stale"]) {
      for (const { suite, id, peer, issue, reason, cause } of policy[state]) {
        const role = peer ? suite + " (peer " + label(peer) + ")" : suite
        lines.push(`${state} ${role} ${id}${cause ? ": " + cause : ""}: ${issue} — ${reason}`)
      }
    }
    lines.push("Release policy: " + policy.verdict)
  }
  return lines.join("\n")
}
