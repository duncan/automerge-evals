// Render CI artifacts, or run the full matrix locally when no directory is supplied.
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { labelOf, read, root } from "./schema.js"

const manifest = read(join(root, "versions.json"))
const { repository, adapters } = manifest
export { adapters }

export function collect(directory, name, command) {
  if (directory) return read(join(directory, name + ".json"))
  const [exe, ...args] = command
  const run = spawnSync(exe, args, { cwd: root, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 })
  if (run.error) throw run.error
  if (run.stderr) process.stderr.write(run.stderr)
  if (run.status !== 0) process.exitCode = 1
  return JSON.parse(run.stdout)
}

const suites = [
  ["behavior", "Behavior", "run"],
  ["reference", "Fixture imports", "fixtures", "run"],
  ["interop", "Interoperability", "interop"],
  ["random", "Shared scalar keys, operation IDs", "generate", "--seed", "42", "--count", "100"],
  ["values", "Shared scalar keys, distinct values", "generate", "--profile", "values", "--seed", "42", "--count", "100"],
  ["pastvalues", "Historical distinct values", "generate", "--profile", "pastvalues", "--seed", "42", "--count", "100"],
  ["disjoint", "Disjoint scalar keys", "generate", "--disjoint", "--seed", "42", "--count", "100"],
]

export function report(name, directory) {
  const adapter = adapters[name]
  const label = labelOf(manifest, name)
  const pairs = new Set()
  const partnerGaps = new Map()
  const gaps = new Map()
  const passing = []
  const expectedFailures = []
  const failures = []
  const rows = []
  for (const [file, title, ...args] of suites) {
    const command = [process.execPath, "automerge-eval", ...args, "--all", "--json"]
    const { results } = collect(directory, file, command)
    const cases = results.filter((r) => r.adapters.includes(name))
    if (!cases.length) throw Error("Missing " + label + " results in " + file)
    // A self-pair tests the same requirements without depending on another binding.
    const self = new Map(
      cases.filter((r) => r.adapters.every((a) => a === name)).map((r) => [r.id, r]),
    )
    for (const r of cases) {
      if (!self.has(r.id)) throw Error("Missing " + label + " self-pair for " + r.id)
      if (r.adapters.some((a, i) => r.versions[i] !== adapters[a].version))
        throw Error("Adapter version mismatch in " + file + " for " + r.id)
      if (file === "interop") pairs.add(r.adapters.join("->"))
      if (r.status === "unsupported") {
        const id = r.seed === undefined ? r.id : title + " (generated)"
        const partner = r.adapters.find((a) => a !== name)
        if (partner && self.get(r.id).status === "unsupported") continue
        if (partner) {
          const key = labelOf(manifest, partner) + " · `" + r.reason + "`"
          if (!partnerGaps.has(key)) partnerGaps.set(key, new Set())
          partnerGaps.get(key).add(id)
        } else {
          if (!gaps.has(r.reason)) gaps.set(r.reason, new Set())
          gaps.get(r.reason).add(id)
        }
      }
    }
    if (args[0] !== "generate") {
      const ids = Object.entries(Object.groupBy(cases, (r) => r.id))
        .filter(([, group]) => group.every((r) => r.status === "passed"))
        .map(([id]) => id)
      if (ids.length) passing.push("- **" + title + "** · " + ids.join(", "))
    }
    for (const r of cases.filter((r) => r.status === "expected-failure")) {
      expectedFailures.push(
        "- `" + r.id + "` (" + r.adapters.join("->") + ") — " + (r.reason || r.error),
      )
    }
    for (const r of cases.filter((r) => ["failed", "infrastructure-error"].includes(r.status))) {
      failures.push("- `" + r.reproduce + "` — " + (r.error || r.reason))
    }
    const counts = Object.groupBy(cases, (r) => r.status)
    const n = (status) => counts[status]?.length ?? 0
    const seeds = new Set(cases.map((r) => r.seed).filter((x) => x !== undefined))
    const suffix = seeds.size === 1 ? " seed)" : " seeds)"
    const rowTitle = seeds.size ? title + " (" + seeds.size + suffix : title
    const other =
      cases.length - n("passed") - n("unsupported") - n("failed") - n("infrastructure-error")
    rows.push([rowTitle, n("passed"), n("unsupported"), n("failed"), n("infrastructure-error"), other])
    if (n("failed") || n("infrastructure-error")) process.exitCode = 1
  }

  console.log("# Automerge " + label + " " + adapter.version + " coverage\n")
  const revision = adapter.revision
  if (name === "swift") {
    console.log(
      "SwiftPM resolved [" + adapter.package + "](" + adapter.source + "/tree/" + revision +
      ") at `" + revision + "`. The release Cargo.lock pins the Automerge Rust crate at " +
      adapter.rustCore + ".\n",
    )
  } else {
    console.log("[" + adapter.package + " " + adapter.version + "](" + repository +
      "/tree/" + revision + ") · Upstream revision `" + revision + "`.\n")
  }
  console.log(
    "Only runs involving " + label + " are counted. Interoperability covers " + pairs.size +
    " ordered pairs, counting the self-pair once. Each fixture case checks a document and individual changes.\n",
  )
  console.log(
    "| Suite | Passed | Unsupported | Failed | Infrastructure errors | Skipped or expected failures |",
  )
  console.log("| --- | ---: | ---: | ---: | ---: | ---: |")
  for (const row of rows) console.log("| " + row.join(" | ") + " |")
  console.log("\n## Hand-authored cases passing in every applicable run\n")
  console.log(passing.join("\n"))
  if (failures.length) console.log("\n## Failures\n\n" + failures.join("\n"))
  if (expectedFailures.length)
    console.log("\n## Expected failures\n\n" + expectedFailures.join("\n"))
  console.log("\n## Missing capabilities\n")
  if (name === "javascript" && gaps.has("numeric64@1") && gaps.has("list-text@1")) {
    console.log(
      "The JavaScript adapter cannot preserve all 64-bit numeric types or reliably identify a text object directly inside a list. Its cursors work only on text, and it has no public API for element IDs.\n",
    )
  }
  if (name === "swift" && gaps.has("conflicts@1")) {
    console.log(
      "Swift 0.7.2 has marks but no spans or block markers. Its cursors move only after a deleted element and cannot be rebuilt from their description, and it has no element IDs. Swift getAll returns a set of values. It cannot attach operation IDs to scalar candidates or distinguish equal assignments. Even an assertion that no hidden candidates remain requires this capability. The values and pastvalues profiles check winners and distinct candidate sets on shared keys without claiming operation IDs or multiplicity. The separate disjoint schedule keeps concurrent text, list and counter edits while giving each writer its own scalar key.\n",
    )
  }
  for (const [reason, ids] of gaps) {
    console.log("- `" + reason + "` · " + [...ids].sort().join(", "))
  }
  if (!gaps.size) console.log("No unsupported single-adapter or self-pair cases.")
  if (partnerGaps.size) {
    console.log("\n## Unsupported pairings\n")
    console.log("These cases were unsupported only in runs with the indicated partner. The table includes both directions.\n")
    for (const [partner, ids] of partnerGaps) console.log("- " + partner + " · " + [...ids].sort().join(", "))
  }
}
