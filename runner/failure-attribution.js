// Read upgrade artifacts only. Neither xfail reasons nor issue links are signatures.
import { isDeepStrictEqual as equal } from "node:util"
import { isMain } from "./is-main.js"
import { read, root } from "./schema.js"
import { classify } from "./upgrade.js"

function currentPins() {
  const manifest = read(root + "versions.json")
  return new Map(Object.entries({ ...manifest.adapters, ...manifest.builds }))
}
const text = (s) => typeof s === "string" && s.trim().length > 0
const failure = (status) => status === "failed" || status === "expected-failure"
const key = ({ id, suite, peer }) => JSON.stringify([id, suite, peer])

function checkSide(row, result, outcome, build, peer) {
  const pair = { scenario: [build], fixture: [build], self: [build, build],
    writer: [build, peer], reader: [peer, build] }[row.suite]
  if (result?.id !== row.id || !equal(result.adapters, pair.map(b => b.name)) ||
      !equal(result.versions, pair.map(b => b.version)) || !text(result.reproduce))
    throw Error(`inconsistent participants or missing evidence for ${row.id}`)
  const { status, error, reason, operation, path } = result
  const normalized = status === "failed" && error === undefined && reason?.startsWith("unexpected pass: ")
    ? "unexpected-pass" : status === "failed" && error && !operation ? "infrastructure-error" : status
  if (outcome !== normalized || !["passed", "failed", "expected-failure", "unsupported", "skipped", "infrastructure-error"].includes(status))
    throw Error(`invalid outcome for ${row.id}`)
  if (!failure(outcome)) return
  // Rejections carry expected/actual too, but have no assertion path. Never match diagnostics.
  if (result.crash !== undefined || !text(error) || !text(operation?.op) || !Object.hasOwn(result, "actual") || !Object.hasOwn(result, "expected") ||
      !["specified", "invariant", "reference", "proposed"].includes(result.basis) || !text(result.source) ||
      (row.suite === "fixture" ? result.step !== undefined : !(Number.isInteger(result.step) && result.step > 0)) ||
      (path === undefined ? result.expected !== "operation accepted" || result.actual !== error
        : !text(path) || error !== "difference at " + path || equal(result.expected, result.actual)))
    throw Error(`invalid failure evidence for ${row.id}`)
}

export function indexUpgrade({ format, baseline, candidate, peers, results }) {
  if (format !== 1 || !Array.isArray(peers) || !Array.isArray(results) || !results.length)
    throw Error("expected nonempty upgrade --json format 1")
  for (const b of [baseline, candidate, ...peers]) {
    if (!text(b?.name) || !text(b.version) || !text(b.revision)) throw Error("missing build identity")
  }
  const fixed = new Map(peers.map(b => [b.name, b]))
  if (fixed.size !== peers.length || baseline.name === candidate.name) throw Error("duplicate build")
  for (const b of [baseline, candidate]) {
    if (fixed.has(b.name) && !equal(b, fixed.get(b.name))) throw Error(`inconsistent peer: ${b.name}`)
  }
  const rows = new Map()
  for (const row of results) {
    const { id, suite, peer, before, after, transition, from, to } = row
    if (!text(id) || !["scenario", "fixture", "self", "writer", "reader"].includes(suite) ||
        (["writer", "reader"].includes(suite) ? !fixed.has(peer) : peer !== undefined))
      throw Error(`invalid comparison ${key(row)}`)
    if (rows.has(key(row))) throw Error(`duplicate comparison ${key(row)}`)
    checkSide(row, before, from, baseline, fixed.get(peer))
    checkSide(row, after, to, candidate, fixed.get(peer))
    if (classify(before, after) !== transition) throw Error(`invalid transition for ${id}`)
    rows.set(key(row), row)
  }
  return { candidate, fixed, rows }
}

function signature({ step, operation, path, expected, actual, basis, source, seed }) {
  return { step, operation, path, expected, actual, basis, source, seed }
}

function compare(row, peer, target, ref) {
  const build = ref.candidate
  const other = ref.rows.get(key(row))
  if (!other) return { build, comparison: "missing-row" }
  const evidence = {
    build, peerBuild: ref.fixed.get(row.peer), outcome: other.to, result: other.after,
    repeatsBaselineRevision: target.baseline.revision === build.revision,
  }
  let comparison
  if (peer && !equal(peer, ref.fixed.get(peer.name))) comparison = "different-peer"
  else if (target.candidate.revision === build.revision) comparison = "same-revision"
  else if (!failure(other.to)) comparison = "no-reference-failure"
  else if (!row.after.path || !other.after.path) comparison = "non-assertion"
  else comparison = equal(signature(row.after), signature(other.after)) ? "signature-match" : "different-signature"
  return { ...evidence, comparison }
}

// Offline companions supply pins derived from their verified manifests and lockfiles.
export function attribution(target, references, pins = currentPins()) {
  if (!references.length) throw Error("provide at least one pinned reference upgrade")
  const { candidate, fixed, rows } = indexUpgrade(target)
  const refs = references.map(indexUpgrade)
  const seen = new Set()
  for (const { candidate: b } of refs) {
    const pin = pins.get(b.name)
    if (!pin || b.version !== pin.version || b.revision !== pin.revision) throw Error(`not a pinned reference: ${b.name}`)
    if (seen.has(b.name)) throw Error(`duplicate reference: ${b.name}`)
    seen.add(b.name)
  }
  const findings = []
  for (const row of rows.values()) {
    if (!failure(row.to)) continue
    const peer = fixed.get(row.peer)
    findings.push({ ...row, peerBuild: peer, cause: "unresolved",
      evidence: refs.map(ref => compare(row, peer, target, ref)) })
  }
  return { baseline: target.baseline, candidate, findings }
}

if (isMain(import.meta)) {
  try {
    const [target, ...refs] = process.argv.slice(2)
    if (!refs.length) throw Error("usage: node runner/failure-attribution.js TARGET.json REFERENCE.json ...")
    console.log(JSON.stringify(attribution(read(target), refs.map(read)), null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
