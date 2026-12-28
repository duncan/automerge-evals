import { blocks } from "./upgrade.js"
import { code, details } from "./readiness-markdown.js"

const key = ({ suite, id, peer }) => JSON.stringify([suite, id, peer])
const failure = status => status === "failed" || status === "expected-failure"
const raw = "[raw](upgrade/upgrade.json)"

function role({ suite, peer }) {
  return code(suite) + (peer ? ` (fixed peer ${code(peer)})` : "")
}

function observation(status, r) {
  if (!failure(status)) {
    if (status === "infrastructure-error") return code(r.error ?? r.reason)
    return r.reason ? code(r.reason) : ""
  }
  const step = r.step === undefined ? "" : `step ${code(r.step)} `
  const difference = r.path
    ? `${code(r.path)}: expected ${code(JSON.stringify(r.expected))}, got ${code(JSON.stringify(r.actual))}`
    : `rejected: ${code(r.error)}`
  return `${step}${code(r.operation.op)} · ${difference} · ${code(r.basis)} · ${code(r.source)}`
}

function references({ evidence }, i) {
  const lines = [`  - [References](attribution/index.json) ${code(`/attribution/findings/${i}/evidence`)}`]
  for (const { build, comparison, outcome, result, repeatsBaselineRevision } of evidence) {
    let line = `    - ${code(build.name)} ${code(build.version)}: `
    if (outcome) line += `${code(outcome)} · `
    line += code(comparison)
    if (repeatsBaselineRevision) line += " (repeats baseline revision)"
    // Don't infer a signature from a shared issue, reason or rejection message.
    if (result && comparison !== "signature-match") {
      const detail = observation(outcome, result)
      if (detail) line += ` · ${detail}`
    }
    lines.push(line)
  }
  return lines.join("\n")
}

function finding(row, i, refs) {
  const { id, transition, from, to, before, after } = row
  const lines = [`- **${code(transition)}** · ${role(row)} · ${code(id)}: ${code(from)} → ${code(to)} · ${raw} ${code(`/results/${i}`)}`]
  for (const [label, status, result] of [["Baseline", from, before], ["Candidate", to, after]]) {
    const detail = observation(status, result)
    if (detail) lines.push(`  - ${label}: ${detail}${result.issue ? ` · ${code(result.issue)}` : ""}`)
  }
  if (failure(to) && refs) lines.push(refs.get(key(row)) ?? "  - Missing reference evidence")
  if (transition === "regression") lines.push("  - Next: reproduce the first failure on the candidate and baseline before attributing it to a build change.")
  if (transition === "coverage-lost") lines.push("  - Next: check the candidate’s capabilities and skip conditions against the baseline.")
  if ([from, to].includes("unexpected-pass")) lines.push("  - Review the expected failure for this build name before treating the pass as a fix.")
  if (failure(from) || from === "infrastructure-error") lines.push(`  - Replay baseline: ${code(before.reproduce)}`)
  lines.push(`  - Replay candidate: ${code(after.reproduce)}`)
  return lines.join("\n")
}

// Only routine coverage changes go here. Losses, failures and unexpected
// passes get individual findings, even when newly executed.
function groupCoverage(groups, row, i) {
  const { transition, suite, peer, from, to, before, after } = row
  const group = JSON.stringify([transition, suite, peer, from, to, before.reason, after.reason])
  if (!groups.has(group)) groups.set(group, { row, indices: [] })
  groups.get(group).indices.push(i)
}

function coverage({ row, indices }) {
  const { transition, from, to, before, after } = row
  const side = (status, r) => code(status) + (r.reason ? ` (${code(r.reason)})` : "")
  return `- ${code(transition)} · ${role(row)} · ${side(from, before)} → ${side(to, after)}: ${indices.length} · ${raw} zero-based results indices ${code(indices)}`
}

export function findingsSection(report, attribution) {
  const refs = attribution && new Map(attribution.index.attribution.findings.map((row, i) => [key(row), references(row, i)]))
  const blockers = [], review = [], fixes = [], groups = new Map()
  for (const [i, row] of report.results.entries()) {
    const { transition, from, to } = row
    // An infrastructure error also needs investigation.
    if (blocks(transition, to) || transition === "infrastructure-error")
      blockers.push(finding(row, i, refs))
    else if (failure(to) || [from, to].includes("unexpected-pass")) review.push(finding(row, i, refs))
    else if (transition === "fix") fixes.push(finding(row, i, refs))
    else if (["coverage-gained", "not-run"].includes(transition)) groupCoverage(groups, row, i)
  }
  const sections = ["## Upgrade findings"]
  if (refs?.size) sections.push("Reference comparisons use the same suite, case and fixed peer direction. A signature match does not establish cause.")
  if (blockers.length) sections.push("### Strict blockers and infrastructure errors", blockers.join("\n"))
  if (review.length) sections.push("### Other failures and unexpected passes", review.join("\n"))
  if (fixes.length) sections.push(details("Fixes", fixes.join("\n")))
  if (groups.size) sections.push(details("Other coverage gains and cases not run", [...groups.values()].map(coverage).join("\n")))
  if (sections.length === 1) sections.push(`Only ordinary passes in this selection. ${raw}`)
  return sections.join("\n\n")
}
