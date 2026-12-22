// Treat a lost capability or unexpected failure as a CI regression, even if remaining cases pass.
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { read, root } from "../runner/schema.js"
import { generate, PROFILES } from "../generators/random.js"

// Known public-API capability limitations per pinned adapter.
// Dropping any other capability causes CI to fail immediately.
const expectedMissingCapabilities = {
  rust: new Set(),
  javascript: new Set(["numeric64@1", "list-text@1", "list-cursors@1", "elements@1"]),
  swift: new Set([
    "conflicts@1",
    "spans@1",
    "cursor-before@1",
    "cursor-exchange@1",
    "elements@1",
  ]),
}

function loadScenarioMetadata() {
  const dir = root + "scenarios/"
  const scenarios = new Map()
  const knownXfails = new Set()
  for (const file of readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".json"))) {
    const s = read(dir + file)
    scenarios.set(s.id, s)
    for (const [key, known] of Object.entries(s.xfail || {})) if (known) knownXfails.add(key + ":" + s.id)
  }
  return { scenarios, knownXfails }
}

const nonDefaultProfiles = PROFILES.filter((p) => p !== "default")

function resolveScenario(id, scenarios) {
  if (scenarios.has(id)) return scenarios.get(id)
  let m
  if ((m = /^(generated|disjoint)-(\d+)$/.exec(id))) {
    return generate(Number(m[2]), { profile: "default", disjoint: m[1] === "disjoint" })
  }
  if ((m = /^(disjoint-)?([a-z]+)-(\d+)$/.exec(id)) && nonDefaultProfiles.includes(m[2])) {
    return generate(Number(m[3]), { profile: m[2], disjoint: Boolean(m[1]) })
  }
  return null
}

function isDisjointGenerated(id) {
  if (/^disjoint-\d+$/.test(id)) return true
  const m = /^disjoint-([a-z]+)-\d+$/.exec(id)
  return Boolean(m && nonDefaultProfiles.includes(m[1]))
}

export function verifyCoverageReport(report, { platform = process.platform } = {}) {
  const { results, summary } = report
  assert.ok(summary.passed > 0, "expected at least one passing case")
  const manifest = read(root + "versions.json")
  const names = Object.keys(manifest.adapters).filter(
    (k) => !manifest.adapters[k].platforms || manifest.adapters[k].platforms.includes(platform),
  )
  const expected =
    results[0].adapters.length === 2
      ? names.flatMap((writer) => names.map((reader) => writer + "->" + reader))
      : names
  for (const [id, cases] of Object.entries(Object.groupBy(results, (r) => r.id))) {
    assert.deepEqual(cases.map((r) => r.adapters.join("->")).sort(), [...expected].sort(), id)
  }
  const { scenarios, knownXfails } = loadScenarioMetadata()
  for (const result of results) {
    const scenario = resolveScenario(result.id, scenarios)
    assert.ok(scenario, "unrecognized scenario ID in coverage report: " + result.id)
    if (result.status === "passed") continue
    if (result.status === "expected-failure") {
      assert.ok(
        knownXfails.has(result.adapters.join("->") + ":" + result.id),
        "unexpected expected-failure: " + JSON.stringify(result),
      )
      continue
    }
    assert.equal(result.status, "unsupported", "unexpected failure: " + JSON.stringify(result))
    // Disjoint generated schedules intentionally avoid conflicts@1 and must pass everywhere.
    assert.ok(
      !isDisjointGenerated(result.id),
      "disjoint schedule must not be unsupported: " + result.id,
    )
    const missing = (result.reason || "").split(", ").filter(Boolean)
    assert.ok(missing.length > 0, "unsupported result missing reason: " + JSON.stringify(result))
    for (const cap of missing) {
      assert.ok(
        scenario.requires.includes(cap),
        `adapter reported missing ${cap} not required by ${result.id}`,
      )
      const explained = result.adapters.some((a) => expectedMissingCapabilities[a]?.has(cap))
      assert.ok(explained, `unexplained missing capability ${cap} for ${JSON.stringify(result)}`)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  for (const file of process.argv.slice(2)) {
    const report = read(file)
    console.log(file, report.summary)
    verifyCoverageReport(report)
  }
}
