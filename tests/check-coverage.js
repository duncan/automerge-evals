// Treat a lost capability or unexpected failure as a CI regression, even if remaining cases pass.
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { isMain } from "../runner/is-main.js"
import { read, root, validateScenario } from "../runner/schema.js"
import { generate, PROFILES } from "../generators/random.js"

// Known public-API capability limitations per pinned adapter.
// Dropping any other capability causes CI to fail immediately.
const expectedMissingCapabilities = {
  rust: new Set(),
  javascript: new Set(["numeric64@1", "list-text@1", "text-elements@1", "list-cursors@1", "elements@1",
    "read-only-switch@1", "cursor-bytes@1", "rescue@1", "utf8@1", "grapheme@1"]),
  swift: new Set([
    "text-elements@1",
    "conflicts@1",
    "spans@1",
    "cursor-before@1",
    "cursor-exchange@1",
    "elements@1",
    "edit-at@1",
    "edit-patches@1",
    "authors@1",
    "read-only-sync@1",
    "read-only-switch@1",
    "start-cursors@1",
    "cursor-bytes@1",
    "replace-block@1",
    "missing-changes@1",
    "rescue@1",
    "utf8@1",
    "utf16@1",
    "grapheme@1",
  ]),
}

function loadScenarioMetadata() {
  const dir = root + "scenarios/"
  const scenarios = new Map()
  const knownXfails = new Set()
  for (const file of readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".json"))) {
    const s = validateScenario(read(dir + file))
    scenarios.set(s.id, s)
    for (const [key, known] of Object.entries(s.xfail || {})) if (known) knownXfails.add(key + ":" + s.id)
  }
  return { scenarios, knownXfails }
}

function resolveScenario(id, scenarios) {
  if (scenarios.has(id)) return scenarios.get(id)
  const [, disjoint, profile, seed] = /^(disjoint-)?([a-z]+)-(\d+)$/.exec(id) ?? []
  if (PROFILES.includes(profile))
    return validateScenario(generate(Number(seed), { profile, disjoint: Boolean(disjoint) }))
  return null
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
    if (/^(?:values|pastvalues)-\d+$/.test(result.id)) assert.fail("distinct-value schedule must run on every pair: " + result.id)
    // Disjoint generated schedules intentionally avoid conflicts@1 and must pass everywhere.
    assert.ok(
      !(result.id.startsWith("disjoint-") && !scenarios.has(result.id)),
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

if (isMain(import.meta)) {
  for (const file of process.argv.slice(2)) {
    const report = read(file)
    console.log(file, report.summary)
    verifyCoverageReport(report)
  }
}
