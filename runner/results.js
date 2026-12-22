// Run every pinned build and write the table in README.md. With --check, only compare it.
// With --head, run the builds from adapters/build-head.js and print their table and failures.
import { execFile } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { root, read } from "./schema.js"

const START = "<!-- results:start -->"
const END = "<!-- results:end -->"
const labels = { rust: "Rust", javascript: "JavaScript", swift: "Swift" }
const link = (url) => "[" + url.replace(/^https:\/\/github\.com\/(.+)\/issues\/(\d+)$/, "$1#$2") + "](" + url + ")"

export function render(manifest, [behavior, interop, fixtures], { failures } = {}) {
  const builds = { ...manifest.adapters, ...manifest.builds }
  const cell = (results, name) => {
    const own = results.filter((r) => r.adapters.includes(name))
    if (!own.length) throw Error("no results for " + name)
    const n = (status) => own.filter((r) => r.status === status).length
    const parts = [n("passed") + " passed"]
    const failed = n("failed") + n("infrastructure-error")
    if (failed) parts.push(failed + " **failed**")
    const known = n("expected-failure")
    if (known) parts.push(known + " known failure" + (known === 1 ? "" : "s"))
    if (n("unsupported")) parts.push(n("unsupported") + " unsupported")
    return parts.join(", ")
  }
  const lines = [
    "| Implementation | Version | Scenarios | Interop pairs | Fixture imports |",
    "| --- | --- | --- | --- | --- |",
  ]
  const family = (name) => builds[name].family ?? name
  const names = Object.keys(manifest.adapters).flatMap((f) =>
    Object.keys(builds).filter((name) => family(name) === f),
  )
  if (names.length !== Object.keys(builds).length) throw Error("build names an unknown family")
  for (const name of names)
    lines.push(
      "| " +
        [labels[family(name)] ?? family(name), builds[name].version]
          .concat([behavior, interop, fixtures].map((results) => cell(results, name)))
          .join(" | ") +
        " |",
    )

  const known = new Map()
  const failed = []
  for (const r of [...behavior, ...interop, ...fixtures]) {
    if (r.status === "passed" || r.status === "unsupported") continue
    if (r.status !== "expected-failure") {
      if (!failures) throw Error("cannot publish " + r.status + ": " + r.reproduce)
      failed.push("* `" + r.reproduce + "` · " + r.status + (r.reason ? ": " + r.reason.replaceAll("<", "&lt;") : ""))
      continue
    }
    if (!known.has(r.id)) known.set(r.id, new Map())
    known.get(r.id).set(r.reason, r.issue)
  }
  if (known.size) lines.push("", "Known failures:", "")
  for (const [id, reasons] of [...known].sort(([a], [b]) => (a < b ? -1 : 1)))
    for (const [reason, issue] of reasons)
      lines.push("* `" + id + "` · " + reason.replaceAll("<", "&lt;") + (issue ? " (" + link(issue) + ")" : ""))
  if (failed.length) lines.push("", "Failures:", "", ...failed)
  return lines.join("\n")
}

export function replaceTable(text, table) {
  const [before, rest, extra] = text.split(START)
  const [, after, more] = rest?.split(END) ?? []
  if (after === undefined || extra !== undefined || more !== undefined)
    throw Error("expected one pair of results markers")
  return before + START + "\n" + table + "\n" + END + after
}

async function main() {
  const head = process.argv.includes("--head")
  const manifest = read(root + (head ? "head/versions.json" : "versions.json"))
  const missing = Object.entries(manifest.adapters).filter(
    ([, a]) => a.platforms && !a.platforms.includes(process.platform),
  )
  if (missing.length)
    throw Error("results need every adapter; " + missing.map(([k]) => k) + " cannot run here")
  const suite = async (...args) => {
    // Exit 1 still produces a report. render rejects the failures it contains.
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["automerge-eval", ...args, "--versions", "--json", ...(head ? ["--manifest", "head/versions.json"] : [])],
      { cwd: root, maxBuffer: 512 * 1024 * 1024 },
    ).catch((e) => {
      if (e.code !== 1 || !e.stdout) throw e
      return e
    })
    return JSON.parse(stdout).results
  }
  const suites = await Promise.all([suite("run"), suite("interop"), suite("fixtures", "run")])
  const table = render(manifest, suites, { failures: head })
  if (head) {
    console.log(table)
    if (suites.flat().some((r) => ["failed", "infrastructure-error"].includes(r.status))) process.exitCode = 1
    return
  }
  const path = root + "README.md"
  const text = readFileSync(path, "utf8")
  const updated = replaceTable(text, table)
  if (process.argv.includes("--check")) {
    if (updated !== text) throw Error("README results are out of date. Run npm run results")
  } else writeFileSync(path, updated)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
