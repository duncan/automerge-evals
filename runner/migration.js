import { parseArgs } from "node:util"
import { pathToFileURL } from "node:url"
import { Adapter } from "./adapter.js"
import { compare, Difference, evaluate } from "./evaluate.js"
import { read, readManifest, root, validateScenario } from "./schema.js"

// A fresh commit may have any hash. Once observed, that hash, its author and its
// exact immediate dependencies must survive every subsequent edit and merge.
export function checkBallotHistory({ base, local, revised, counted, merged, closed }) {
  function edit(name, before, after, actor) {
    compare(1, after.heads.length, name + "/headCount")
    const [hash] = after.heads
    compare(false, Object.hasOwn(before.graph, hash), name + "/reusedHash")
    compare({ ...before.graph, [hash]: before.heads }, after.graph, name + "/graph")
    compare({ ...before.actors, [hash]: actor }, after.actors, name + "/actors")
  }
  edit("base", { graph: {}, actors: {}, heads: [] }, base, "aa")
  edit("local", base, local, "bb")
  edit("revised", base, revised, "cc")
  edit("counted", revised, counted, "dd")
  compare([...local.heads, ...counted.heads].sort(), merged.heads, "merged/heads")
  compare({ ...local.graph, ...counted.graph }, merged.graph, "merged/graph")
  compare({ ...local.actors, ...counted.actors }, merged.actors, "merged/actors")
  edit("closed", merged, closed, "bb")
}

export function ballot() {
  return validateScenario(read(root + "migrations/offline-votes.json"), { migration: true })
}

export function route(names, file) {
  const { refs: pinned } = readManifest(file)
  if (new Set(names).size !== 3 || names.length !== 3) throw Error("expected three distinct build names")
  return names.map((name) => {
    if (!Object.hasOwn(pinned, name)) throw Error("unknown build " + name)
    if (pinned[name].platforms?.includes(process.platform) === false) throw Error(name + " cannot run here")
    return pinned[name]
  })
}

function quote(arg) {
  return /^[\w./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'"
}

async function main(args) {
  const { values: { manifest }, positionals } = parseArgs({
    args, allowPositionals: true, options: { manifest: { type: "string" } },
  })
  const names = positionals.length ? positionals : ["rust-0.12.0", "javascript", "rust"]
  const builds = route(names, manifest)
  const scenario = ballot()
  const pool = new Map()
  try {
    for (const [i, name] of names.entries()) pool.set(name, new Adapter(builds[i]))
    const result = await evaluate(scenario, names, pool)
    if (result.status === "passed") {
      try {
        checkBallotHistory(result.observations)
      } catch (e) {
        if (!(e instanceof Difference)) throw e
        Object.assign(result, e, { status: "failed", error: e.message, basis: "invariant", source: scenario.source })
      }
    }
    const selected = manifest ? ["--manifest", manifest] : []
    result.reproduce = "npm run migration -- " + [...selected, ...names].map(quote).join(" ")
    console.log(JSON.stringify({ format: 1, summary: { [result.status]: 1 }, results: [result] }, null, 2))
    if (result.status !== "passed") process.exitCode = 1
  } finally {
    for (const adapter of pool.values()) adapter.stop()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message)
    process.exitCode = 2
  })
