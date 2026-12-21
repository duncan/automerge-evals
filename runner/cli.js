import { parseArgs, isDeepStrictEqual } from "node:util"
import { readdirSync, writeFileSync, mkdirSync } from "node:fs"
import { root, read, validateScenario } from "./schema.js"
import { Adapter } from "./adapter.js"
import { evaluate } from "./evaluate.js"
import { generateFixture, verifyFixture, evaluateFixture } from "./fixtures.js"
import { generate } from "../generators/random.js"

const str = { type: "string" },
  bool = { type: "boolean" }
const help = `automerge-eval list | validate | run | interop | replay FILE
               generate --seed 42 --count 10 [--out DIR] [--disjoint]
               fixtures generate|verify|run
               compare BEFORE.json AFTER.json
Options: --adapter NAME | --all (default), --pair WRITER,READER,
         --id ID, --manifest FILE, --json`
function diffReports(before, after) {
  function index(file) {
    const report = read(file)
    if (report.format !== 1) throw Error("expected report format 1")
    return new Map(report.results.map((r) => [r.id + " " + r.adapters.join("->"), r]))
  }
  const a = index(before),
    b = index(after),
    diff = []
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(key),
      y = b.get(key)
    const behavior = (r) => r && { ...r, versions: undefined, reproduce: undefined }
    if (!isDeepStrictEqual(behavior(x), behavior(y))) diff.push({ key, before: x, after: y })
  }
  return diff
}

function output(results, json) {
  const summary = {}
  for (const r of results) {
    summary[r.status] = (summary[r.status] || 0) + 1
    if (json) continue
    const names = r.adapters.map((k, i) => k + "@" + r.versions[i]).join(" -> ")
    console.log(r.status, r.id, names, r.reason || "")
    if (r.error || r.status === "failed") {
      const { observations, ...details } = r
      console.log(JSON.stringify(details, null, 2))
    }
  }
  console.log(
    json ? JSON.stringify({ format: 1, summary, results }, null, 2) : JSON.stringify(summary),
  )
  if (summary.failed || summary["infrastructure-error"]) process.exitCode = 1
}

async function main() {
  const {
    values: o,
    positionals: [cmd, arg, other],
  } = parseArgs({
    allowPositionals: true,
    options: {
      json: bool,
      all: bool,
      adapter: str,
      id: str,
      pair: str,
      seed: str,
      count: str,
      disjoint: bool,
      out: str,
      manifest: str,
      help: bool,
    },
  })
  if (!cmd || o.help) return console.log(help)
  if (o.disjoint && cmd !== "generate") throw Error("--disjoint requires generate")
  if (cmd === "compare") {
    const differences = diffReports(arg, other)
    console.log(JSON.stringify(differences, null, 2))
    if (differences.length) process.exitCode = 1
    return
  }
  if (!["list", "validate", "run", "interop", "replay", "generate", "fixtures"].includes(cmd))
    throw Error(help)
  const manifest = read(o.manifest || root + "versions.json")
  if (manifest.protocol !== 1) throw Error("unsupported manifest")
  const refs = manifest.adapters
  if (!Object.keys(refs).length) throw Error("manifest must declare adapters")
  if ([o.pair, o.adapter, o.all].filter(Boolean).length > 1)
    throw Error("choose just one of --pair, --all and --adapter")
  const files = new Map()
  function load(path) {
    const scenario = validateScenario(read(path))
    if (files.has(scenario.id)) throw Error("duplicate ID " + scenario.id)
    files.set(scenario.id, path)
    return scenario
  }
  let cases
  if (cmd === "replay") cases = [load(arg)]
  else if (cmd === "generate") {
    const seed = Number(o.seed ?? 42),
      count = Number(o.count ?? 1)
    if (
      !Number.isInteger(seed) ||
      !Number.isInteger(count) ||
      seed < 0 ||
      count < 1 ||
      seed + count > 2147483648
    )
      throw Error("expected nonnegative 31-bit seed and positive count within range")
    cases = Array.from({ length: count }, (_, i) =>
      validateScenario(generate(seed + i, { disjoint: o.disjoint })),
    )
  } else {
    const dir = root + "scenarios/"
    cases = readdirSync(dir, { recursive: true })
      .filter((x) => x.endsWith(".json"))
      .sort()
      .map((f) => {
        try {
          return load(dir + f)
        } catch (e) {
          throw Error(f + ": " + e.message)
        }
      })
    if (cmd === "run" || cmd === "interop")
      cases = cases.filter((s) => (cmd === "interop") === (s.category === "interop"))
    if (cmd === "fixtures") {
      if (!["generate", "verify", "run"].includes(arg)) throw Error(help)
      cases = cases.filter((s) => s.fixture)
      if (arg === "verify" && !o.id) {
        const ids = new Set(cases.map(s => s.id + ".json"))
        for (const f of readdirSync(root + "fixtures/"))
          if (f.endsWith(".json") && !ids.has(f)) throw Error("orphaned fixture " + f)
      }
    }
  }
  if (o.id) cases = cases.filter((s) => s.id === o.id)
  if (!cases.length) throw Error("no matching scenarios")
  if (cmd === "list" || cmd === "validate") {
    if (o.json) console.log(JSON.stringify(cases))
    else if (cmd === "list") for (const s of cases) console.log(s.category, s.id, s.description)
    else console.log("Validated", cases.length, "scenarios")
    return
  }
  const matrix = cases[0].category === "interop"
  if (o.pair && (!matrix || o.pair.split(",").length !== 2))
    throw Error("--pair requires interop and two names")
  const names = o.adapter
    ? [o.adapter]
    : Object.keys(refs).filter((k) => !refs[k].platforms || refs[k].platforms.includes(process.platform))
  if (!o.pair && !names.length) throw Error("no adapters configured for " + process.platform)
  let pairs = o.pair
    ? [o.pair.split(",")]
    : matrix
      ? names.flatMap((x) => names.map((y) => [x, y]))
      : names.map((x) => [x])
  if (cmd === "fixtures" && arg !== "run") {
    const writer = o.adapter || "rust"
    pairs = [[writer]]
  }
  const pool = new Map(),
    results = []
  const save = (s, dir) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(dir + "/" + s.id + ".json", JSON.stringify(s, null, 2) + "\n")
  }
  try {
    for (const name of new Set(pairs.flat())) {
      if (!Object.hasOwn(refs, name)) throw Error("unknown adapter " + name)
      pool.set(name, new Adapter(refs[name]))
    }
    for (const s of cases) {
      if (cmd === "generate" && o.out) save(s, o.out)
      for (const pair of pairs) {
        const name = pair[0]
        let work
        if (cmd === "fixtures") {
          const ref = refs[name],
            file = files.get(s.id)
          work =
            arg === "generate"
              ? generateFixture(ref, file)
              : arg === "verify"
                ? verifyFixture(ref, file)
                : evaluateFixture
        }
        const r = await evaluate(s, pair, pool, work)
        const command =
          cmd === "generate"
            ? "generate --seed " + s.seed + (o.disjoint ? " --disjoint" : "")
            : cmd === "replay"
              ? "replay " + JSON.stringify(arg)
              : (cmd === "fixtures" ? "fixtures " + arg : cmd) + " --id " + s.id
        r.reproduce =
          "./automerge-eval " +
          command +
          (matrix ? " --pair " + pair.join(",") : " --adapter " + name) +
          (o.manifest ? " --manifest " + JSON.stringify(o.manifest) : "")
        if (cmd === "generate" && ["failed", "infrastructure-error"].includes(r.status))
          save(s, "failures")
        results.push(r)
      }
    }
  } finally {
    for (const adapter of pool.values()) adapter.stop()
  }
  output(results, o.json)
  if (cmd === "fixtures" && arg !== "run" && results.some(r => r.status !== "passed"))
    process.exitCode = 1
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 2
})
