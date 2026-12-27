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
const blocks = (transition, to) =>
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

// Pair by construction. A fixture and its source scenario are separate comparisons, as are
// writing to and reading from each fixed peer (even when one side is also the peer).
export async function upgrade(cases, refs, { baseline, candidate, peer = [], manifest }) {
  if (!baseline || !candidate || baseline === candidate)
    throw Error("upgrade requires distinct --baseline NAME and --candidate NAME")
  if (new Set(peer).size !== peer.length) throw Error("duplicate --peer")
  const names = new Set([baseline, candidate, ...peer])
  for (const name of names) if (!Object.hasOwn(refs, name)) throw Error("unknown adapter " + name)
  const build = (name) => ({ name, version: refs[name].version, revision: refs[name].revision })
  const pool = new Map(), results = [], summary = {}
  let exitCode = 0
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
    summary[transition] = (summary[transition] ?? 0) + 1
    if (transition === "infrastructure-error") exitCode = 2
    else if (blocks(transition, to)) exitCode ||= 1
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
  if (!results.length) throw Error("no comparisons")
  if (results.length === summary["not-run"]) exitCode = 2
  return { format: 1, baseline: build(baseline), candidate: build(candidate), peers: peer.map(build), summary, results, exitCode }
}

export function renderUpgrade({ baseline, candidate, peers, results, summary, exitCode }) {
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
  lines.push(JSON.stringify(summary), verdict)
  return lines.join("\n")
}
