import { code, details } from "./readiness-markdown.js"

export function checkpointSummary({ index, reports }) {
  const count = status => reports.filter(r => r.status === status).length
  const infra = count("infrastructure-error")
  const label = index.format === "swift-checkpoints/v1" ? "Historical v1 (no repeat-put): " : ""
  return `${label}**${index.exitCode === 0 ? "NO REGRESSIONS" : "BLOCKED"} (exit ${index.exitCode})** · seed ${reports[0].seed} · ${reports.length} runs: ` +
    `${count("passed")} passed · ${count("failed")} failed · ${infra} infrastructure error${infra === 1 ? "" : "s"} · ${count("unsupported")} unsupported`
}

// Also included before the replay line, so the hosted job summary shows
// each build even without access to the artifact links.
export function checkpointMatrix({ reports }) {
  const columns = ["Checkpoint build", "Exchange", "Registers", "Register documents"]
  if (reports.some(r => r.suite === "repeat-put")) columns.push("Repeat put")
  const lines = [`| ${columns.join(" | ")} |`, "|" + " --- |".repeat(columns.length)]
  for (const [name, rows] of Object.entries(Object.groupBy(reports, r => r.adapter))) {
    const cells = rows.map(r => {
      if (r.passed === undefined) return r.status
      const failed = r.scheduled - r.passed
      return `${r.passed}/${r.scheduled} passed` + (failed ? `; ${failed} failed` : "")
    })
    lines.push(`| ${name} ${code(rows[0].version)} | ${cells.join(" | ")} |`)
  }
  return lines.join("\n")
}

export function checkpointSection({ index, reports }) {
  const registerSuites = index.format === "swift-checkpoints/v2" ? "registers, register documents and repeat-put" : "both register suites"
  const lines = ["## Checkpoints", "",
    `[Scheduled inputs only, seed ${reports[0].seed}](checkpoints/index.json). This gate is separate from the strict upgrade. ` +
    `The fork and both Rust builds must pass every route. The pinned Swift 0.7.2 baseline may reject inspection on the eight seeded U+FEFF exchange routes and lacks conflict operation IDs for ${registerSuites}. Failed and unsupported runs remain non-passes.`, "",
    "| Adapter | Suite | Outcome | Routes passed / scheduled |", "| --- | --- | --- | --- |"]
  const failures = []
  // The verifier fixes adapter names, suite names and filenames to the plan.
  for (const [i, { adapter, version, suite, file }] of index.runs.entries()) {
    const { status, results, scheduled, error } = reports[i]
    const passed = results.filter(row => row.status === "passed").length
    const routes = scheduled == null && !results.length ? "—" : `${passed} / ${scheduled ?? "unknown"}`
    const raw = `checkpoints/${file}`
    lines.push(`| ${adapter} ${code(version)} | [${suite}](${raw}) | ${status} | ${routes} |`)
    const label = `[${adapter} · ${suite}](${raw})`
    if (error) failures.push(`- ${label} · ${status} · ${code(error)}`)
    for (const [j, row] of results.entries()) {
      if (row.status === "passed") continue
      failures.push(`- ${label} /results/${j} · ${row.status} · ${code(row.id)} · stage ${code(row.stage ?? "not recorded")} · ${code(row.error)}`)
    }
  }
  if (failures.length) lines.push("", details("Checkpoint failures and infrastructure errors", failures.join("\n")))
  return lines.join("\n")
}
