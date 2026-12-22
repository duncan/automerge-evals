// Compare every pinned build with the rules in Automerge's binary format draft and write the table
// in docs/binary-format.md. With --check, only compare it. With --manifest FILE, print the table for
// the builds in that manifest. Differences are recorded, not failures: the draft gives way to the
// reference implementation.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { RULES } from "../generators/format-rules.js"
import { Adapter, Rejection } from "./adapter.js"
import { inspectFile } from "./format.js"
import { replaceTable, requirePlatform } from "./results.js"
import { labelOf, read, root } from "./schema.js"

const PATH = root + "docs/binary-format.md"
// WebAssembly and Swift catch a panic and report it. In Rust it ends the process. Anything else that
// is not a rejection is a mistake in this program, so do not blame the build for it.
const panicked = (adapter, e) => {
  if (e instanceof Rejection) return /panic/i.test(e.message)
  if (adapter.dead) return true
  throw e
}

// Ordinary documents, to check the files that a build writes. Covers concurrent actors, nested
// objects, deletions, long text, and keys whose UTF-8 and UTF-16 orders differ.
async function written(send) {
  const files = []
  const save = async (doc) => {
    files.push(await send("save", { doc }))
    files.push(...(await send("changes", { doc, since: [] })))
  }
  const edit = (doc, ...edits) => send("edit", { doc, do: edits })
  await send("create", { doc: "a", actor: "bb" })
  await save("a")
  await edit("a", ["put", ["\uffee"], { bool: true }], ["put", ["\u{1f30a}"], { int: "-65" }], ["put", ["é"], { str: "é" }])
  await edit("a", ["put", ["map"], { map: {} }], ["put", ["list"], { list: [] }])
  await edit("a", ["insert", ["list", 0], { int: "64" }], ["insert", ["list", 1], { bool: false }])
  await edit("a", ["put", ["text"], { text: "" }], ["splice", ["text"], 0, 0, "The same words again. ".repeat(40)])
  await send("fork", { doc: "b", from: "a", actor: "aa" })
  await edit("a", ["put", ["map", "z"], { bool: true }], ["put", ["map", "x"], { null: null }], ["splice", ["text"], 3, 5, "🇬🇧"])
  await edit("b", ["put", ["map", "z"], { bool: false }], ["insert", ["list", 1], { str: "new" }], ["del", ["é"]])
  await edit("b", ["del", ["list", 0]], ["splice", ["text"], 0, 3, ""])
  await save("b")
  await send("merge", { doc: "a", from: "b" })
  await edit("a", ["put", ["map", "z"], { str: "after" }])
  await save("a")
  return files.map((f) => inspectFile(Buffer.from(f, "hex")))
}

// Returns null if the build follows the rule for this file, or how it differs.
async function readCase(adapter, send, c) {
  const load = (doc, actor, data) => send("load", { doc, actor, data })
  try {
    await load("a", "ee", c.bytes.toString("hex"))
  } catch (e) {
    if (panicked(adapter, e)) return "panics"
    return "state" in c ? "rejects" : null
  }
  if (!("state" in c)) return "accepts"
  try {
    if (c.state && !isDeepStrictEqual((await send("inspect", { doc: "a" })).state, c.state)) return "differs"
    const saved = await send("save", { doc: "a" })
    const document = inspectFile(Buffer.from(saved, "hex")).chunks[0]
    if (document?.kind !== "document") return "saves a damaged file"
    if (c.heads && !isDeepStrictEqual(document.heads, c.heads)) return "differs"
    if (c.keeps && !c.keeps(document)) return "drops it"
    try {
      await load("b", "ef", saved)
    } catch (e) {
      return panicked(adapter, e) ? "panics" : "saves a damaged file"
    }
    return null
  } catch (e) {
    return panicked(adapter, e) ? "panics" : "rejects"
  }
}

// Map each rule to a list of differences for one build. Empty means that it follows the rule.
export async function check(definition, rules = RULES) {
  const adapter = new Adapter(definition)
  const results = new Map()
  try {
    const send = (op, input) => adapter.send({ op, ...input })
    const { version } = await send("hello")
    if (definition.version && version !== definition.version)
      throw Error("expected version " + definition.version + ", got " + version)
    const files = await written(send)
    for (const { id, read: cases = [], write } of rules) {
      const found = []
      for (const c of cases) {
        if (adapter.dead) {
          adapter.start()
          await send("hello")
        } else await send("reset")
        const difference = await readCase(adapter, send, c)
        if (difference) found.push({ difference, name: c.name })
      }
      if (write && files.some((f) => f.broken.has(id))) found.push({ difference: "writes", name: "its own files" })
      results.set(id, found)
    }
    const other = [...new Set(files.flatMap((f) => [...f.broken]))].filter((id) => !rules.some((r) => r.id === id))
    if (other.length) throw Error("cannot read the files that " + version + " writes: " + other)
  } finally {
    adapter.stop()
  }
  return results
}

export function render(builds, rules = RULES) {
  const names = [...builds.keys()]
  const cell = (found) => (found.length ? [...new Set(found.map((f) => f.difference))].join(", ") : "✓")
  const row = (...cells) => "| " + cells.join(" | ") + " |"
  const lines = [
    row("Rule", "Checks", ...names),
    row("---", "---", ...names.map(() => "---")),
    ...rules.map((r) =>
      row(
        "`" + r.id + "`" + (r.level === "should" ? " (should)" : ""),
        [r.read && "read", r.write && "write"].filter(Boolean).join(", "),
        ...names.map((n) => cell(builds.get(n).get(r.id))),
      ),
    ),
    row("**Followed**", "", ...names.map((n) => rules.filter((r) => !builds.get(n).get(r.id).length).length + " of " + rules.length)),
    "",
    "Differences:",
    "",
  ]
  for (const r of rules) {
    const where = new Map()
    for (const n of names)
      for (const f of builds.get(n).get(r.id)) {
        const key = f.name + ": " + f.difference
        where.set(key, [...(where.get(key) ?? []), n])
      }
    if (!where.size) continue
    lines.push("* `" + r.id + "`" + (r.note ? " · " + r.note : ""))
    for (const [key, on] of where) lines.push("  * " + key + (on.length === names.length ? " (every build)" : " (" + on.join(", ") + ")"))
  }
  lines.push("", "Rules:", "")
  for (const r of rules)
    lines.push("* `" + r.id + "` · " + r.section + " · " + r.text + (r.untested ? " Reading is not tested: " + r.untested : ""))
  return lines.join("\n")
}

async function main() {
  const { values: o } = parseArgs({ options: { check: { type: "boolean" }, manifest: { type: "string" } } })
  if (o.check && o.manifest) throw Error("--check compares only the pinned builds")
  const manifest = read(o.manifest ? resolve(o.manifest) : root + "versions.json")
  const all = { ...manifest.adapters, ...manifest.builds }
  requirePlatform(all)
  const names = Object.keys(manifest.adapters).flatMap((f) => Object.keys(all).filter((n) => (all[n].family ?? n) === f))
  const builds = new Map(
    await Promise.all(
      names.map(async (n) => {
        const family = all[n].family ?? n
        return [labelOf(manifest, family) + " " + all[n].version, await check({ ...all[n], family })]
      }),
    ),
  )
  if (builds.size !== names.length) throw Error("two builds have the same version")
  const table = render(builds)
  if (o.manifest) return console.log(table)
  const text = readFileSync(PATH, "utf8")
  const updated = replaceTable(text, table)
  if (!o.check) writeFileSync(PATH, updated)
  else if (updated !== text) throw Error("The binary format results are out of date. Run npm run format-rules")
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
