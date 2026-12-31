// Render only verified, saved evidence. Never start an adapter or follow paths from a report.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { evidenceContext } from "./evidence.js"
import { isMain } from "./is-main.js"
import { checkpointMatrix, checkpointSection, checkpointSummary } from "./readiness-checkpoints.js"
import { coverageSection, coverageSummary } from "./readiness-coverage.js"
import { findingsSection } from "./readiness-findings.js"
import { code, details } from "./readiness-markdown.js"
import { verify as attribution } from "./swift-attribution.js"
import { verify as checkpoints } from "./swift-checkpoints.js"
import { verify as coverage } from "./swift-coverage.js"
import { verify as migration } from "./swift-migration.js"
import { verify as native } from "./swift-native.js"
import { releasePolicy } from "./upgrade.js"

const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const companions = { attribution, coverage, checkpoints, migration, native }

function load(dir, revision) {
  const bundle = join(dir, "upgrade")
  assert(lstatSync(bundle).isDirectory(), "expected an upgrade directory")
  const parent = evidenceContext(bundle, { includeUpgrade: true })
  if (revision !== undefined) assert.equal(parent.index.evalsRevision, revision, "wrong evals revision")
  const data = {}, unavailable = {}, errors = []
  for (const [name, verify] of Object.entries(companions)) {
    const path = join(dir, name)
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) {
        unavailable[name] = "Missing — not supplied"
        continue
      }
      assert(stat.isDirectory(), "expected a directory, not a file or symlink")
      data[name] = verify(bundle, path)
    } catch (error) {
      unavailable[name] = "**Invalid — excluded**"
      errors.push(`${name}: ${error.message.split("\n")[0].slice(0, 240)}`)
    }
  }
  // Each verifier reads the parent independently. Never join across a replacement.
  assert.equal(evidenceContext(bundle).indexSha256, parent.indexSha256, "upgrade changed during review")
  for (const [name, result] of Object.entries(data)) {
    const index = name === "native" ? result.swift : result.index
    assert.equal(index.indexSha256, parent.indexSha256, `wrong upgrade for ${name}`)
  }
  return { ...parent, data, unavailable, errors }
}

function policySection(file, report) {
  if (!file) return ""
  assert(lstatSync(file).isFile(), "expected a regular policy file")
  const bytes = readFileSync(file)
  const policy = releasePolicy(JSON.parse(bytes))(report)
  const lines = [`## Release policy: ${policy.verdict} (exit ${policy.exitCode})`,
    `\nRecomputed separately from the supplied policy (SHA-256 ${code(digest(bytes))}). The strict verdict does not change. Only the first failing assertion is observed; policy does not cover checkpoints, migration or native checks.`,
    `Policy scope: ${code(policy.baseline)} → ${code(policy.candidate)}.\n`]
  for (const state of ["accepted", "resolved", "stale"]) {
    lines.push(`- ${state}: ${policy[state].length}`)
    for (const e of policy[state]) {
      const peer = e.peer ? ` with ${code(e.peer)}` : ""
      lines.push(`  - ${code(e.suite)} ${code(e.id)}${peer}: ${code(e.issue)} — ${code(e.reason)}${e.cause ? ` (${code(e.cause)})` : ""}`)
    }
  }
  return lines.join("\n")
}

function nativeSummary({ swift }) {
  const count = status => swift.checks.filter(c => c.status === status).length
  const baseline = swift.status === "error" ? "probe error; checks not run" :
    `${count("passed")} passed, ${count("failed")} failed, ${count("observation-only")} observation-only`
  return `Released Swift: ${baseline}. **Fork unavailable** — no matching probe.`
}

function nativeSection({ swift }) {
  const lines = ["## Direct Swift API", "", nativeSummary({ swift }), "",
    `[Released checks](native/swift.json) · [Fork status](native/swift-fork.json) · [Raw output](native/swift-api.json) · [Diagnostics](native/stderr.txt)`, "",
    `Probe: ${code(swift.probe.command.join(" "))} — ${swift.probe.signal ? code(swift.probe.signal) : `exit ${swift.probe.exitCode}`}.`]
  if (swift.status === "error") return lines.join("\n")
  lines.push("", "| Check | Result | Observation |", "| --- | --- | --- |")
  for (const c of swift.checks) {
    const o = c.observation
    const display = c.id === "rawDate" ? `${o.inputMs} → ${o.returnedMs} ms` : code(o)
    lines.push(`| ${code(c.id)} v${c.revision} | ${c.status} | ${display}${c.status === "failed" ? `; expected ${code(c.expectation.expected)}` : ""} |`)
  }
  lines.push("", "Direct dates bypass adapter write adjustments. In Swift 0.7.2 the surviving mark name and value in `unicodeMarkNames.textPatches` can vary between runs of the same binary. A change between those lossy outcomes alone is not a regression.")
  return lines.join("\n")
}

function migrationSection({ index, report }) {
  const [row] = report.results
  const lines = ["## Offline ballot migration", `Swift → Rust 0.12.0 → Swift fork → return: **${row.status}** (exit ${index.exitCode}). [Raw result](migration/migration.json) · [Scenario](migration/offline-votes.json)`]
  if (row.status === "passed") {
    lines.push("The offline edit and all seven votes survived. The merged ballot had two heads; the final five-change history converged after closing.")
  } else {
    const where = row.step ? `Step ${row.step} (${code(row.operation.op)})` : "Migration"
    lines.push(`${where}: ${code(row.error ?? row.reason)}`)
    if (row.path) lines.push(`${code(row.path)}: expected ${code(row.expected)}, got ${code(row.actual)}.`)
  }
  lines.push(`Replay: ${code(row.reproduce)}`)
  return lines.join("\n\n")
}

function provenance({ index, indexSha256, data }) {
  const lines = ["## Evidence and builds", "", `Evals ${code(index.evalsRevision)} · [Upgrade index](upgrade/index.json) SHA-256 ${code(indexSha256)}`, "",
    "| Build | Version | Source revision | Adapter revision | Core pin or declaration |", "| --- | --- | --- | --- | --- |"]
  for (const b of Object.values(index.builds)) {
    lines.push(`| ${code(b.name)} | ${code(b.version)} | ${code(b.revision)} | ${code(b.adapterRevision)} | ${code(b.core.version)} ${code(b.core.source)} |`)
  }
  const historical = data.migration ? "migration" : data.checkpoints ? "checkpoints" : null
  if (historical) {
    const r = data[historical].index.relay
    lines.push(`| ${code(r.name)} | ${code(r.version)} | ${code(r.revision)} | ${code(r.adapterRevision)} | [Relay lock](${historical}/rust-0.12.0.Cargo.lock) |`)
  }
  lines.push("", "Pins and recorded fingerprints describe the capture; offline checks do not prove which code was linked. JavaScript’s core is a declaration.", "",
    "Commands and digests: " + ["upgrade", ...Object.keys(data)].map(name =>
      name === "native" ? "[native](native/swift.json)" : `[${name}](${name}/index.json)`).join(" · "), "",
    details("Capture environment and executable fingerprints", [
      ...Object.entries(index.environment).map(([k, v]) => `- ${code(k)}: ${code(v)}`),
      ...Object.entries(index.binaryDigests).map(([k, v]) => `- ${code(k)} SHA-256: ${code(v)}`),
      ...(data.migration ? [`- Relay SHA-256: ${code(data.migration.index.relay.binarySha256)}`] : []),
      ...(data.checkpoints ? [`- Checkpoint Rust 0.12.0 SHA-256: ${code(data.checkpoints.index.relay.binarySha256)}`] : []),
    ].join("\n")))
  return lines.join("\n")
}

export function readiness(dir, { revision, policy } = {}) {
  const evidence = load(dir, revision)
  const { index, report, data, unavailable, errors } = evidence
  const { summary, results, exitCode } = report
  const selected = index.upgrade.id
  const verdict = results.length === summary["not-run"] ? "NOT RUN" : ["PASSED", "BLOCKED", "INFRASTRUCTURE ERROR"][exitCode]
  const scope = selected === null ? `Full catalog (${evidence.catalog.length} scenarios)` : `**Filtered** to ${code(selected)}`
  const a = data.attribution?.index
  const counts = (n = 0, label) => `${n} ${label}${n === 1 ? "" : "s"}`
  const findings = a && `${counts(a.attribution.findings.length, "candidate failure finding")}; reference exits: ` +
    a.runs.map(r => `${r.candidate} ${r.exitCode}`).join(", ")
  const transitionCounts = Object.entries(summary).map(([k, v]) => `${code(k)} ${v}`).join(" · ")
  const candidateOutcomes = Object.entries(Object.groupBy(results, r => r.to))
    .map(([k, rows]) => `${code(k)} ${rows.length}`).join(" · ")
  const gained = results.filter(r => r.transition === "coverage-gained" && r.to === "passed").length
  const fork = index.builds["swift-fork"].core
  const lines = ["# Swift upgrade review", "",
    `**Strict upgrade: ${verdict} (exit ${exitCode})** · ${scope} · ${counts(results.length, "comparison")}`, "",
    `Swift ${code(report.baseline.version)} → swift-fork ${code(report.candidate.version)} · fixed peers: ${report.peers.map(p => code(`${p.name} ${p.version}`)).join(", ")}`, "",
    `Fork core: ${code(fork.version)} ${fork.revision ? `at ${code(fork.revision)}` : "from crates.io"}. This verdict covers only the selected upgrade, not full conformance or release approval.`, ""]
  if (errors.length) lines.push("**Invalid evidence excluded.**", ...errors.map(e => `- ${code(e)}`), "")
  lines.push("| Evidence | Outcome |", "| --- | --- |",
    `| [Strict upgrade](upgrade/upgrade.json) | ${counts(summary.regression, "regression")} · ${summary.fix ?? 0} ${summary.fix === 1 ? "fix" : "fixes"} · ${summary["coverage-gained"] ?? 0} coverage gained · ${summary["coverage-lost"] ?? 0} coverage lost |`,
    `| Release policy | ${policy ? "Evaluated separately below" : "Not supplied"} |`,
    `| Attribution | ${unavailable.attribution ?? findings} |`,
    `| Coverage (all builds and pairs) | ${unavailable.coverage ?? coverageSummary(data.coverage)} |`,
    `| Checkpoints (separate gate) | ${unavailable.checkpoints ?? checkpointSummary(data.checkpoints)} |`,
    `| Offline ballot | ${unavailable.migration ?? data.migration.report.results[0].status} |`,
    `| Native Swift | ${unavailable.native ?? nativeSummary(data.native)} |`, "",
    ...(data.checkpoints ? [checkpointMatrix(data.checkpoints), ""] : []),
    `Transitions: ${transitionCounts}.`, "",
    `Candidate outcomes: ${candidateOutcomes}.`, "",
    ...(summary["coverage-gained"] ? [`Newly exercised comparisons: ${gained} passed out of ${summary["coverage-gained"]}.`, ""] : []),
    `Replay from the recorded checkout: ${code(index.upgrade.command.join(" "))}`)
  const sections = [lines.join("\n"), policySection(policy, report), findingsSection(report, data.attribution ?? null),
    data.coverage && coverageSection(data.coverage), data.checkpoints && checkpointSection(data.checkpoints),
    data.migration && migrationSection(data.migration),
    data.native && nativeSection(data.native), provenance(evidence)]
  return { markdown: sections.filter(Boolean).join("\n\n") + "\n", exitCode: errors.length ? 2 : 0 }
}

if (isMain(import.meta)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      "evals-revision": { type: "string" }, "accepted-regressions": { type: "string" },
    } })
    if (positionals.length !== 1 || Object.values(values).includes(""))
      throw Error("usage: swift-readiness DIR [--evals-revision SHA] [--accepted-regressions FILE]")
    const result = readiness(positionals[0], { revision: values["evals-revision"], policy: values["accepted-regressions"] })
    process.stdout.write(result.markdown)
    process.exitCode = result.exitCode
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
