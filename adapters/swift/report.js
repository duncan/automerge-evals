// Render CI artifacts, or run the full matrix locally when no directory is supplied.
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))
const read = (file) => JSON.parse(readFileSync(file, "utf8"))
const swift = read(join(root, "versions.json")).adapters.swift
const directory = process.argv[2]

function collect(name, command) {
  if (directory) return read(join(directory, name + ".json"))
  const [exe, ...args] = command
  const run = spawnSync(exe, args, { cwd: root, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 })
  if (run.error) throw run.error
  if (run.stderr) process.stderr.write(run.stderr)
  if (run.status !== 0) process.exitCode = 1
  return JSON.parse(run.stdout)
}

const probe = collect("swift-api", [...swift.command, "--probe"])
const suites = [
  ["behavior", "Behavior", "run"],
  ["reference", "Fixture imports", "fixtures", "run"],
  ["interop", "Interoperability", "interop"],
  ["random", "Shared scalar keys", "generate", "--seed", "42", "--count", "100"],
  ["disjoint", "Disjoint scalar keys", "generate", "--disjoint", "--seed", "42", "--count", "100"],
]
const gaps = new Map()
const passing = []
const failures = []
const rows = []
for (const [file, title, ...args] of suites) {
  const report = collect(file, [process.execPath, "automerge-eval", ...args, "--all", "--json"])
  const cases = report.results.filter((r) => r.adapters.includes("swift"))
  if (!cases.length) throw Error("Missing Swift results in " + file)
  for (const r of cases) {
    if (r.versions[r.adapters.indexOf("swift")] !== swift.version)
      throw Error("Swift version mismatch")
    if (r.status === "unsupported") {
      if (!gaps.has(r.reason)) gaps.set(r.reason, new Set())
      gaps.get(r.reason).add(r.seed === undefined ? r.id : title + " (generated)")
    }
  }
  if (file !== "random" && file !== "disjoint") {
    const ids = Object.entries(Object.groupBy(cases, (r) => r.id))
      .filter(([, group]) => group.every((r) => r.status === "passed"))
      .map(([id]) => id)
    if (ids.length) passing.push("- **" + title + "** · " + ids.join(", "))
  }
  for (const r of cases.filter((r) => ["failed", "infrastructure-error"].includes(r.status))) {
    failures.push("- `" + r.reproduce + "` — " + (r.error || r.reason))
  }
  const counts = Object.groupBy(cases, (r) => r.status)
  const n = (status) => counts[status]?.length ?? 0
  const seeds = new Set(cases.map((r) => r.seed).filter((x) => x !== undefined))
  const label = seeds.size ? title + " (" + seeds.size + " seeds)" : title
  const other =
    cases.length - n("passed") - n("unsupported") - n("failed") - n("infrastructure-error")
  rows.push([label, n("passed"), n("unsupported"), n("failed"), n("infrastructure-error"), other])
  if (n("failed") || n("infrastructure-error")) process.exitCode = 1
}

console.log("# Automerge Swift " + swift.version + " coverage\n")
console.log(
  "SwiftPM resolved [" +
    swift.package +
    "](" +
    swift.source +
    "/tree/" +
    swift.revision +
    ") at `" +
    swift.revision +
    "`. The release Cargo.lock pins the Automerge Rust crate at " +
    swift.rustCore +
    ".\n",
)
console.log(
  "Only runs involving Swift are counted. The five ordered pairs include Swift with itself and both directions with Rust and JavaScript. Each fixture case checks a document and individual changes.\n",
)
console.log(
  "| Suite | Passed | Unsupported | Failed | Infrastructure errors | Skipped or expected failures |",
)
console.log("| --- | ---: | ---: | ---: | ---: | ---: |")
for (const row of rows) console.log("| " + row.join(" | ") + " |")
console.log("\n## Passing hand-authored cases\n")
console.log(passing.join("\n"))
if (failures.length) console.log("\n## Failures\n\n" + failures.join("\n"))
console.log("\n## Missing capabilities\n")
if (gaps.has("conflicts@1")) {
  console.log(
    "Swift getAll returns a set of values. It cannot attach operation IDs to scalar candidates or distinguish equal assignments. Even an assertion that no hidden candidates remain requires this capability. The separate disjoint schedule keeps concurrent text, list and counter edits while giving each writer its own scalar key.\n",
  )
}
for (const [reason, ids] of gaps) {
  console.log("The following cases require `" + reason + "` and did not run.\n")
  for (const id of [...ids].sort()) console.log("- " + id)
}
if (!gaps.size) console.log("No capability gaps in the selected suites.")
console.log("\n## Direct public API observations\n")
console.log(
  "These observations bypass adapter conversions and are separate from the pass counts. The adapter recovers portable object IDs from the version-specific debug representation and checks millisecond conversion before writes.\n",
)
console.log(
  "- Equal assignments produced " +
    probe.equalAssignments.heads +
    " heads. Swift getAll returned " +
    JSON.stringify(probe.equalAssignments.values) +
    ".",
)
for (const id of ["conflict-reload", "historical-conflict"]) {
  for (const [mode, values] of Object.entries(probe[id])) {
    console.log(
      "- " +
        id +
        " (" +
        mode +
        ") returned " +
        JSON.stringify(values.atConflict) +
        " at the conflict and " +
        JSON.stringify(values.current) +
        " at the latest heads.",
    )
  }
}
const obj = probe.objectAfterMerge
console.log(
  "- After merging an earlier-sorting actor, " +
    obj.before +
    " became " +
    obj.after +
    ". Swift equality returned `" +
    obj.equal +
    "`. The original handle read " +
    obj.originalHandleText +
    ".",
)
console.log(
  "- Raw Date input " + probe.rawDate.inputMs + " ms returned " + probe.rawDate.returnedMs + " ms.",
)
console.log("- Reloaded text used `" + probe.loadedTextEncoding + "` indexing.")
