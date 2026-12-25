// Run every pinned build and write the tables in README.md and the known failures in
// docs/results.md. With --check, only compare them.
// With --manifest FILE, run the builds in that manifest and print their table and failures.
import { execFile } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs, promisify } from "node:util"
import { labelOf, root, read } from "./schema.js"

const START = "<!-- results:start -->"
const END = "<!-- results:end -->"
const link = (url) => "[" + url.replace(/^https:\/\/github\.com\/(.+)\/issues\/(\d+)$/, "$1#$2") + "](" + url + ")"

export function render(manifest, [behavior, interop, fixtures], { failures } = {}) {
  const builds = { ...manifest.adapters, ...manifest.builds }
  // Adapters are the build that runs a case, or the one that writes and the one that reads.
  const cell = (results, ...adapters) => {
    const own = results.filter((r) => r.adapters.join() === adapters.join())
    if (!own.length) throw Error("no results for " + adapters.join("->"))
    const n = (status) => own.filter((r) => r.status === status).length
    const parts = [n("passed") + " passed"]
    const failed = n("failed") + n("infrastructure-error")
    if (failed) parts.push(failed + " **failed**")
    const known = n("expected-failure")
    if (known) parts.push(known + " known failure" + (known === 1 ? "" : "s"))
    if (n("skipped")) parts.push(n("skipped") + " skipped")
    if (n("unsupported")) parts.push(n("unsupported") + " unsupported")
    return parts.join(", ")
  }
  const lines = [
    "| Implementation | Version | Scenarios | Fixture imports |",
    "| --- | --- | --- | --- |",
  ]
  const family = (name) => builds[name].family ?? name
  const names = Object.keys(manifest.adapters).flatMap((f) =>
    Object.keys(builds).filter((name) => family(name) === f),
  )
  if (names.length !== Object.keys(builds).length) throw Error("build names an unknown family")
  for (const name of names)
    lines.push(
      "| " +
        [labelOf(manifest, family(name)), builds[name].version]
          .concat([behavior, fixtures].map((results) => cell(results, name)))
          .join(" | ") +
        " |",
    )
  const title = (name) => labelOf(manifest, family(name)) + " " + builds[name].version
  const row = (cells) => "| " + cells.join(" | ") + " |"
  lines.push("", "Interop, with the build that writes in each row and the one that reads in each column:", "")
  lines.push(row(["", ...names.map(title)]), row(["---", ...names.map(() => "---")]))
  for (const writer of names) lines.push(row(["**" + title(writer) + "**", ...names.map((reader) => cell(interop, writer, reader))]))

  const known = new Map()
  const failed = []
  for (const r of [...behavior, ...interop, ...fixtures]) {
    if (r.status === "passed" || r.status === "unsupported") continue
    if (r.status !== "expected-failure") {
      if (!failures) throw Error("cannot publish " + r.status + ": " + r.reproduce + "\n" + (r.reason ?? r.error ?? ""))
      if (r.status === "skipped") continue
      // Differences, rejections and crashes set error. Only an unexpected pass sets reason.
      const detail = (r.reason ?? r.error ?? "").replaceAll("<", "&lt;").replaceAll(/\s+/g, " ")
      failed.push("* `" + r.reproduce + "` · " + r.status + (r.basis ? " (" + r.basis + ")" : "") + (detail && ": " + detail))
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

export function requirePlatform(builds) {
  const missing = Object.keys(builds).filter((k) => builds[k].platforms?.includes(process.platform) === false)
  if (missing.length) throw Error("results need every adapter; " + missing + " cannot run here")
}

// Run a command and return its results. Exit 1 still produces a report, which the caller must check.
export async function runSuite(args) {
  const { stdout } = await promisify(execFile)(process.execPath, ["automerge-eval", ...args, "--json"], {
    cwd: root,
    maxBuffer: 512 * 1024 * 1024,
  }).catch((e) => {
    if (e.code !== 1 || !e.stdout) throw e
    return e
  })
  return JSON.parse(stdout).results
}

async function main() {
  const { values: o } = parseArgs({ options: { check: { type: "boolean" }, manifest: { type: "string" } } })
  if (o.check && o.manifest) throw Error("--check compares only the pinned builds")
  const file = o.manifest ? resolve(o.manifest) : root + "versions.json"
  const manifest = read(file)
  requirePlatform({ ...manifest.adapters, ...manifest.builds })
  // Keep reproduction commands portable when the manifest is in this repository.
  const local = relative(root, file)
  const selected = o.manifest ? ["--manifest", local.startsWith("..") ? file : local] : []
  const suite = (...args) => runSuite([...args, "--versions", ...selected])
  const suites = await Promise.all([suite("run"), suite("interop"), suite("fixtures", "run")])
  const table = render(manifest, suites, { failures: Boolean(o.manifest) })
  if (o.manifest) {
    console.log(table)
    if (suites.flat().some((r) => ["failed", "infrastructure-error"].includes(r.status))) process.exitCode = 1
    return
  }
  const [counts, known = "None."] = table.split("\n\nKnown failures:\n\n")
  for (const [file, content] of [["README.md", counts], ["docs/results.md", known]]) {
    const text = readFileSync(root + file, "utf8")
    const updated = replaceTable(text, content)
    if (!o.check) writeFileSync(root + file, updated)
    else if (updated !== text) throw Error(file + " is out of date. Run npm run results")
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
