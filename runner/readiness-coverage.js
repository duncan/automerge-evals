import { code, details } from "./readiness-markdown.js"

const labels = {
  passed: "P", unsupported: "U", "expected-failure": "E", skipped: "S", failed: "F", "infrastructure-error": "I",
}

function count(reports) {
  const totals = Object.fromEntries(Object.keys(labels).map(status => [status, 0]))
  for (const { summary } of reports)
    for (const [status, n] of Object.entries(summary)) totals[status] += n
  return totals
}

export function coverageSummary({ reports }) {
  const n = count(reports)
  const infra = n["infrastructure-error"], expected = n["expected-failure"]
  return `${n.failed} failed · ${infra} infrastructure error${infra === 1 ? "" : "s"} · ${n.unsupported} unsupported · ` +
    `${expected} expected failure${expected === 1 ? "" : "s"} · ${n.skipped} skipped`
}

function cell(runs) {
  if (!runs.length) return "—"
  const totals = count(runs.map(r => r.report))
  const text = Object.entries(labels).filter(([s]) => totals[s]).map(([s, label]) => totals[s] + label).join(" ")
  return runs.length === 1 ? `[${text}](coverage/${runs[0].file})` : text
}

// evaluate stops at the first unsupported participant. Don't assume it's
// the writer, or infer anything from a skipped or broken self-pair.
function gap(run, i, selfPairs) {
  const { adapters, scope, report } = run
  const { reason } = report.results[i]
  const [a, b] = adapters
  if (!b || a === b) return a
  // verify enforces identical case order within a scope, including seeds.
  const self = adapters.map(name => selfPairs.get(name)?.find(r => r.scope === scope).report.results[i])
  const confirmed = adapters.filter((_, j) => self[j]?.status === "unsupported" && self[j].reason === reason)
  if (confirmed.length && typeof reason === "string") return "confirmed on " + confirmed.join(" and ")
  const executed = self.map(row => ["passed", "expected-failure", "failed"].includes(row?.status))
  if (self.includes(undefined) && executed.some(Boolean))
    return `peer ${executed[0] ? b : a} (other self-pair executed)`
  return "participant unresolved"
}

export function coverageSection({ index, reports }) {
  // v1 verification fixes filenames, scopes and adapter names to the plan.
  const runs = index.runs.map((run, i) => ({ ...run, report: reports[i], name: run.adapters.join(" → ") }))
  const versions = new Map()
  for (const run of runs) run.adapters.forEach((name, i) => versions.set(name, run.report.results[0].versions[i]))
  const pairs = Map.groupBy(runs.filter(r => r.adapters.length === 2), r => r.name)
  const selfPairs = Map.groupBy(runs.filter(r => r.adapters[0] === r.adapters[1]), r => r.adapters[0])
  const scopes = [...new Set(runs.map(r => r.scope))]
  const generated = runs.find(r => r.profile).report.results
  const lines = ["## Coverage", "",
    "[Full catalog and generated sample](coverage/index.json). P passed · U unsupported · E expected failure · S skipped · F failed · I infrastructure error. Zeros omitted; — not in scope.", "",
    "Each adapter includes both pair directions, counting self-pairs once. Adapter totals overlap. Rust and JavaScript include only pairs involving Swift.", "",
    "| Adapter | Scenarios | Fixture imports | Interop | rich | disjoint-rich | values | pastvalues |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"]
  for (const [name, version] of versions) {
    const cells = scopes.map(scope => cell(runs.filter(r => r.scope === scope && r.adapters.includes(name))))
    lines.push(`| ${name} ${code(version)} | ${cells.join(" | ")} |`)
  }
  lines.push("", `Generated seeds ${generated[0].seed}–${generated.at(-1).seed} per pair: rich v3 (operation IDs), ` +
    "rich v3 with `--disjoint` (separate scalar keys), values v2 and pastvalues v1 (distinct values, not operation IDs). " +
    "Pair counts link to raw reports.", "",
    "| Writer → reader | Interop | rich | disjoint-rich | values | pastvalues |",
    "| --- | --- | --- | --- | --- | --- |")
  for (const [pair, entries] of pairs) lines.push(`| ${pair} | ${entries.map(r => cell([r])).join(" | ")} |`)

  const gaps = [], failures = [], other = []
  for (const run of runs) {
    const groups = new Map()
    const raw = `[${run.scope} · ${run.name}](coverage/${run.file})`
    for (const [i, row] of run.report.results.entries()) {
      if (row.status === "passed") continue
      if (row.status === "unsupported") {
        const key = `${gap(run, i, selfPairs)}: ${code(row.reason ?? "reason not recorded")}`
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(i)
        continue
      }
      const target = ["failed", "infrastructure-error"].includes(row.status) ? failures : other
      const why = [row.reason, row.error].filter(x => x != null).map(code)
      if (row.status !== "skipped") why.push(code(row.reproduce))
      target.push([`- ${raw} /results/${i}`, row.status, code(row.id), ...why].join(" · "))
    }
    if (groups.size) gaps.push(`- ${raw} — ` + [...groups].map(([key, ids]) => `${key} (${ids.join(", ")})`).join("; "))
  }
  if (failures.length) lines.push("", details("Failures and infrastructure errors", failures.join("\n")))
  if (gaps.length) lines.push("", details("Unsupported: capability gaps",
    "Numbers are zero-based results indices. A mixed pair reports only the first gap. Self-pairs can confirm a gap without clearing the other participant.\n\n" + gaps.join("\n")))
  if (other.length) lines.push("", details("Expected failures and skips", other.join("\n")))
  return lines.join("\n")
}
