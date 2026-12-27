import { adapters, collect, report } from "../../runner/coverage.js"

const directory = process.argv[2]
const probe = collect(directory, "swift-api", [...adapters.swift.command, "--probe"])
report("swift", directory)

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
console.log("- Canonically equivalent mark names after reload (direct read and diff from empty): `" + JSON.stringify(probe.unicodeMarkNames) + "`.")
