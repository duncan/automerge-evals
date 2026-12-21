// Treat a lost capability as a CI regression, even if the remaining cases pass.
import assert from "node:assert/strict"
import { read } from "../runner/schema.js"

// The stock Swift API omits scalar operation IDs. Limit this exception to the
// reviewed cases and the original generator. Disjoint schedules must still pass.
const swiftConflictCases = new Set([
  "actor-id-lengths",
  "assignment-beats-delete",
  "concurrent-map",
  "counter-candidates",
  "counter-sum",
  "equal-candidates",
  "independent-subkeys",
  "list-counter-conflict",
  "list-resolve",
  "mixed-increment",
  "mixed-string-conflict",
  "nested-conflict-containers",
  "parallel-objects",
  "historical-conflict",
  "conflict-reload",
  "noop-merge",
  "repeat-initial",
  "conflict-changes",
  "winner-delete-reveals-loser",
])
const knownXfails = new Set([
  "javascript:concurrent-list",
  "javascript:deleted-anchor",
  "javascript:counter-candidates",
  "javascript:list-counter-conflict",
  "javascript:mixed-increment",
  "swift:interleaved-actors",
  "swift:conflict-values-unicode",
  "javascript->rust:list-integer-types",
  "javascript->javascript:list-integer-types",
  "javascript->swift:list-integer-types",
])
function knownGap({ adapters, id, reason, status }) {
  if (status === "expected-failure") return knownXfails.has(adapters.join("->") + ":" + id)
  if (status !== "unsupported") return false
  if (adapters.includes("swift") && reason === "conflicts@1")
    return swiftConflictCases.has(id) || /^generated-\d+$/.test(id)
  if (adapters.join() !== "javascript") return false
  return (
    ((id === "wide-numbers" ||
      id === "upstream-exemplar" ||
      id === "numeric64-extrema" ||
      id === "atomic-06-numeric64") &&
      reason === "numeric64@1") ||
    (id === "list-text-id" && reason === "list-text@1")
  )
}

for (const file of process.argv.slice(2)) {
  const { results, summary } = read(file)
  console.log(file, summary)
  assert.ok(summary.passed > 0)
  const names = ["rust", "javascript"]
  if (process.platform === "darwin") names.push("swift")
  const expected =
    results[0].adapters.length === 2
      ? names.flatMap((writer) => names.map((reader) => writer + "->" + reader))
      : names
  for (const [id, cases] of Object.entries(Object.groupBy(results, (r) => r.id))) {
    assert.deepEqual(cases.map((r) => r.adapters.join("->")).sort(), [...expected].sort(), id)
  }
  for (const result of results) {
    if (result.status === "passed") continue
    assert.ok(knownGap(result), JSON.stringify(result))
  }
}
