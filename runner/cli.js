import { parseArgs, isDeepStrictEqual } from "node:util"
import { readdirSync, writeFileSync, mkdirSync } from "node:fs"
import { root, read, readManifest, compact, validateScenario } from "./schema.js"
import { Adapter } from "./adapter.js"
import { evaluate, evaluateWithOracle } from "./evaluate.js"
import {
  generateFixture,
  verifyFixture,
  evaluateFixture,
  evaluateFixtureWithOracle,
  verifyUpstreamManifest,
  checkReference,
  writeReference,
} from "./fixtures.js"
import { upgrade, renderUpgrade } from "./upgrade.js"
import { judge } from "./judge.js"
import { shrinkScenario } from "./shrink.js"
import { generate, PROFILES } from "../generators/random.js"

const str = { type: "string" },
  bool = { type: "boolean" }
const help = `automerge-eval list | validate | run | interop | replay FILE
               list-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               list-changes --adapter NAME [--manifest FILE] [--seed N] [--json]
               counter-changes --adapter NAME [--manifest FILE] [--seed N] [--json]
               list-counter-changes --adapter NAME [--manifest FILE] [--seed N] [--json]
               list-counter-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               mark-saves --adapter NAME [--manifest FILE] [--seed N] [--json]
               mark-groups --adapter NAME [--manifest FILE] [--seed N] [--json]
               mark-group-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               mark-writes --adapter NAME [--manifest FILE] [--seed N] [--json]
               mark-splices --adapter NAME [--manifest FILE] [--seed N] [--json]
               mark-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               mark-read --adapter NAME [--manifest FILE] [--seed N] [--json]
               text-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               text-group-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               text-splices --adapter NAME [--manifest FILE] [--seed N] [--json]
               text-groups --adapter NAME [--manifest FILE] [--seed N] [--json]
               compressed-changes --adapter NAME [--profile identity|threshold] [--manifest FILE] [--seed N] [--json]
               compressed-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               counter-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               map-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               nested-maps --adapter NAME [--manifest FILE] [--seed N] [--json]
               register-histories --adapter NAME [--manifest FILE] [--seed N] [--count N] [--json]
               repeat-put --adapter NAME [--manifest FILE] [--seed N] [--json]
               register-documents --adapter NAME [--manifest FILE] [--seed N] [--json]
               registers --adapter NAME [--manifest FILE] [--seed N] [--json]
               exchange --adapter NAME [--manifest FILE] [--seed N] [--json]
               read-checkpoint --adapter NAME [--manifest FILE] [--seed N] [--json]
               judge --adapter NAME [--manifest FILE] [--without CAPABILITY,...] [--seed N] [--count N]
               generate --seed 42 --count 10 [--profile ${PROFILES.join("|")}] [--out DIR] [--disjoint]
               shrink FILE [--adapter NAME | --pair WRITER,READER] [--oracle NAME] [--out FILE] [--timeout SECONDS]
               fixtures generate|verify|run
               upgrade --baseline NAME --candidate NAME [--peer NAME ...] [--manifest FILE] [--id ID] [--json]
                       [--accepted-regressions FILE]
               compare BEFORE.json AFTER.json
Options: --adapter NAME | --all (default) | --versions (also older builds), --pair WRITER,READER,
         --oracle NAME, --id ID, --manifest FILE, --json`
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
    if (r.status === "failed" || r.status === "infrastructure-error") {
      const { observations, ...details } = r
      console.log(JSON.stringify(details, null, 2))
    }
  }
  console.log(
    json ? JSON.stringify({ format: 1, summary, results }, null, 2) : JSON.stringify(summary),
  )
  if (summary.failed || summary["infrastructure-error"]) process.exitCode = 1
}

// A missing seed stays undefined unless there is a default, so that judge can choose one.
function seeds(o, defaults) {
  const seed = o.seed === undefined ? defaults.seed : Number(o.seed)
  const count = Number(o.count ?? defaults.count)
  if (
    (seed !== undefined && (!Number.isInteger(seed) || seed < 0)) ||
    !Number.isInteger(count) ||
    count < 1 ||
    (seed ?? 0) + count > 2147483648
  )
    throw Error("expected nonnegative 31-bit seed and positive count within range")
  return { seed, count }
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
      versions: bool,
      adapter: str,
      baseline: str,
      candidate: str,
      "accepted-regressions": { ...str, multiple: true },
      peer: { ...str, multiple: true },
      oracle: str,
      id: str,
      pair: str,
      seed: str,
      count: str,
      profile: str,
      disjoint: bool,
      out: str,
      manifest: str,
      timeout: str,
      without: str,
      help: bool,
    },
  })
  if (!cmd || o.help) return console.log(help)
  const checkpoints = {
    "read-checkpoint": async () => (await import("./read-checkpoint.js")).readCheckpoint,
    exchange: async () => (await import("./exchange.js")).exchange,
    registers: async () => (await import("./registers.js")).registers,
    "register-documents": async () => (await import("./register-documents.js")).registerDocuments,
    "repeat-put": async () => (await import("./repeat-put.js")).repeatPut,
    "register-histories": async () => (await import("./register-histories.js")).registerHistories,
    "nested-maps": async () => (await import("./nested-maps.js")).nestedMaps,
    "list-documents": async () => (await import("./list-documents.js")).listDocuments,
    "list-changes": async () => (await import("./list-changes.js")).listChanges,
    "counter-changes": async () => (await import("./counter-changes.js")).counterChanges,
    "list-counter-changes": async () => (await import("./list-counter-changes.js")).listCounterChanges,
    "list-counter-documents": async () => (await import("./list-counter-documents.js")).listCounterDocuments,
    "mark-saves": async () => (await import("./mark-saves.js")).markSaves,
    "mark-groups": async () => (await import("./mark-groups.js")).markGroups,
    "mark-group-documents": async () => (await import("./mark-group-documents.js")).markGroupDocuments,
    "mark-writes": async () => (await import("./mark-writes.js")).markWrites,
    "mark-splices": async () => (await import("./mark-splices.js")).markSplices,
    "mark-documents": async () => (await import("./mark-documents.js")).markDocuments,
    "mark-read": async () => (await import("./mark-read.js")).markRead,
    "text-documents": async () => (await import("./text-documents.js")).textDocuments,
    "text-group-documents": async () => (await import("./text-group-documents.js")).textGroupDocuments,
    "text-splices": async () => (await import("./text-splices.js")).textSplices,
    "text-groups": async () => (await import("./text-groups.js")).textGroups,
    "compressed-changes": async () => (await import("./compressed-changes.js")).compressedChanges,
    "compressed-documents": async () => (await import("./compressed-documents.js")).compressedDocuments,
    "counter-documents": async () => (await import("./counter-documents.js")).counterDocuments,
    "map-documents": async () => (await import("./map-documents.js")).mapDocuments,
  }
  if (Object.hasOwn(checkpoints, cmd)) {
    if (arg !== undefined || !o.adapter) throw Error(cmd + " requires --adapter NAME and no positional arguments")
    const extra = { "compressed-changes": "profile", "register-histories": "count" }[cmd]
    for (const key of Object.keys(o))
      if (key !== extra && !["adapter", "manifest", "seed", "json"].includes(key)) throw Error(cmd + " does not take --" + key)
    if (o.seed !== undefined && !/^(0|[1-9][0-9]*)$/.test(o.seed)) throw Error("expected nonnegative 31-bit seed")
    if (o.count !== undefined && !/^[1-9][0-9]*$/.test(o.count)) throw Error("expected positive count")
    const { seed, count } = seeds(o, { count: 1 })
    const { refs } = readManifest(o.manifest)
    if (!Object.hasOwn(refs, o.adapter)) throw Error("unknown adapter " + o.adapter)
    const run = await checkpoints[cmd]()
    const report = await run(o.adapter, refs[o.adapter], seed, cmd === "compressed-changes" ? o.profile : count)
    const { evidence, results, ...summary } = report
    if (cmd !== "read-checkpoint" && cmd !== "exchange" && !o.json && report.status !== "passed") {
      summary.firstFailure = results.find(r => r.status !== "passed")
    }
    console.log(JSON.stringify(o.json ? report : summary, null, 2))
    process.exitCode = report.status === "infrastructure-error" ? 2 : report.status === "passed" ? 0 : 1
    return
  }
  const policies = o["accepted-regressions"]
  if (policies && (cmd !== "upgrade" || policies.length !== 1 || !policies[0]))
    throw Error("--accepted-regressions requires upgrade and one file")
  if (cmd === "upgrade") {
    if (arg !== undefined) throw Error("upgrade takes no positional arguments")
    for (const key of Object.keys(o))
      if (!["baseline", "candidate", "peer", "manifest", "id", "json", "accepted-regressions"].includes(key))
        throw Error("upgrade does not take --" + key)
  } else if (o.baseline !== undefined || o.candidate !== undefined || o.peer)
    throw Error("--baseline, --candidate and --peer require upgrade")
  if (o.without && cmd !== "judge") throw Error("--without requires judge")
  if (o.disjoint && cmd !== "generate") throw Error("--disjoint requires generate")
  if (o.profile && cmd !== "generate") throw Error("--profile requires generate")
  if (o.timeout && cmd !== "shrink") throw Error("--timeout requires shrink")
  if (o.timeout && !(Number(o.timeout) > 0)) throw Error("expected positive --timeout")
  if (
    o.oracle &&
    !(
      ["run", "interop", "replay", "generate", "shrink"].includes(cmd) ||
      (cmd === "fixtures" && arg === "run")
    )
  )
    throw Error("--oracle requires run, interop, replay, generate, shrink or fixtures run")
  if (cmd === "compare") {
    const differences = diffReports(arg, other)
    console.log(JSON.stringify(differences, null, 2))
    if (differences.length) process.exitCode = 1
    return
  }
  if (!["list", "validate", "run", "interop", "replay", "generate", "shrink", "fixtures", "judge", "upgrade"].includes(cmd))
    throw Error(help)
  const { manifest, refs } = readManifest(o.manifest || undefined)
  if ([o.pair, o.adapter, o.all, o.versions].filter(Boolean).length > 1)
    throw Error("choose just one of --pair, --all, --versions and --adapter")
  if (cmd === "judge") {
    if (!o.adapter) throw Error("judge requires --adapter NAME")
    if (o.id || o.json) throw Error("judge runs everything and prints text, so it takes no --id or --json")
    const { text, passed } = await judge(manifest, o.adapter, {
      file: o.manifest,
      ...seeds(o, { count: 50 }),
      without: o.without?.split(","),
    })
    console.log(text)
    if (!passed) process.exitCode = 1
    return
  }
  const ids = new Set()
  function load(path) {
    const scenario = validateScenario(read(path))
    if (ids.has(scenario.id)) throw Error("duplicate ID " + scenario.id)
    ids.add(scenario.id)
    return scenario
  }
  let cases
  if (cmd === "replay" || cmd === "shrink") cases = [load(arg)]
  else if (cmd === "generate") {
    const { seed, count } = seeds(o, { seed: 42, count: 1 })
    const profile = o.profile || "rich"
    if (!PROFILES.includes(profile))
      throw Error("expected --profile in " + PROFILES.join(", "))
    cases = Array.from({ length: count }, (_, i) =>
      validateScenario(generate(seed + i, { disjoint: o.disjoint, profile })),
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
        const known = new Set(["reference.json", ...cases.map(s => s.id + ".json")])
        for (const f of readdirSync(root + "fixtures/"))
          if (f.endsWith(".json") && !known.has(f)) throw Error("orphaned fixture " + f)
        verifyUpstreamManifest()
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
  if (cmd === "upgrade") {
    const report = await upgrade(cases, refs, o, policies && read(policies[0]))
    console.log(o.json ? JSON.stringify(report, null, 2) : renderUpgrade(report))
    process.exitCode = report.policy?.exitCode ?? report.exitCode
    return
  }
  const matrix = cases[0].category === "interop"
  if (o.pair && (!matrix || o.pair.split(",").length !== 2))
    throw Error("--pair requires interop and two names")
  const names = o.adapter
    ? [o.adapter]
    : Object.keys(o.versions ? refs : manifest.adapters).filter((k) => !refs[k].platforms || refs[k].platforms.includes(process.platform))
  if (!o.pair && !names.length) throw Error("no adapters configured for " + process.platform)
  let pairs = o.pair
    ? [o.pair.split(",")]
    : matrix
      ? names.flatMap((x) => names.map((y) => [x, y]))
      : names.map((x) => [x])
  if (o.oracle && !o.adapter && !o.pair) {
    pairs = pairs.filter((p) => !p.every((k) => k === o.oracle))
    if (!pairs.length) throw Error("no candidate adapters other than oracle " + o.oracle)
  }
  if (cmd === "fixtures" && arg !== "run") {
    const writer = o.adapter || "rust"
    pairs = [[writer]]
    // One fixture cannot move to another release alone.
    if (arg !== "generate" || o.id) checkReference(refs[writer])
  }
  const pool = new Map(),
    results = []
  const save = (s, dir) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(dir + "/" + s.id + ".json", JSON.stringify(compact(s), null, 2) + "\n")
  }
  try {
    const needed = new Set(pairs.flat())
    if (o.oracle) needed.add(o.oracle)
    for (const name of needed) {
      if (!Object.hasOwn(refs, name)) throw Error("unknown adapter " + name)
      const adapter = new Adapter(refs[name], { timeout: Number(o.timeout ?? 15) })
      adapter.name = name
      pool.set(name, adapter)
    }
    if (cmd === "shrink") {
      if (pairs.length !== 1) throw Error("shrink requires --adapter NAME or --pair WRITER,READER")
      const shrunk = await shrinkScenario(cases[0], pairs[0], pool, { oracle: o.oracle })
      const outPath = o.out || arg.replace(/\.json$/, "") + ".shrunk.json"
      writeFileSync(outPath, JSON.stringify(shrunk.scenario, null, 2) + "\n")
      const summary = {
        originalSteps: shrunk.originalSteps,
        shrunkSteps: shrunk.shrunkSteps,
        attempts: shrunk.attempts,
        out: outPath,
        reproduce:
          "./automerge-eval replay " +
          JSON.stringify(outPath) +
          (matrix ? " --pair " + pairs[0].join(",") : " --adapter " + pairs[0][0]) +
          (o.oracle ? " --oracle " + o.oracle : "") +
          (o.manifest ? " --manifest " + JSON.stringify(o.manifest) : ""),
      }
      console.log(JSON.stringify(summary, null, 2))
      return
    }
    for (const s of cases) {
      if (cmd === "generate" && o.out) save(s, o.out)
      let oracleResult
      if (o.oracle && cmd !== "fixtures") {
        const oraclePair = matrix ? [o.oracle, o.oracle] : [o.oracle]
        oracleResult = await evaluate(s, oraclePair, pool)
      }
      for (const pair of pairs) {
        const name = pair[0]
        let work
        if (cmd === "fixtures") {
          work =
            arg === "generate"
              ? generateFixture()
              : arg === "verify"
                ? verifyFixture()
                : o.oracle
                  ? evaluateFixtureWithOracle(pool.get(o.oracle))
                  : evaluateFixture
        }
        const r =
          cmd === "fixtures"
            ? await evaluate(s, pair, pool, work)
            : await evaluateWithOracle(s, pair, pool, {
                oracle: o.oracle,
                oracleResult,
              })
        const command =
          cmd === "generate"
            ? "generate --seed " +
              s.seed +
              (o.profile ? " --profile " + o.profile : "") +
              (o.disjoint ? " --disjoint" : "")
            : cmd === "replay"
              ? "replay " + JSON.stringify(arg)
              : (cmd === "fixtures" ? "fixtures " + arg : cmd) + " --id " + s.id
        r.reproduce =
          "./automerge-eval " +
          command +
          (matrix ? " --pair " + pair.join(",") : " --adapter " + name) +
          (o.oracle ? " --oracle " + o.oracle : "") +
          (o.manifest ? " --manifest " + JSON.stringify(o.manifest) : "")
        if (cmd === "generate" && ["failed", "infrastructure-error"].includes(r.status)) {
          save(s, "failures")
          const { observations, ...details } = r
          writeFileSync(
            "failures/" + s.id + "." + pair.join("-") + ".failure.json",
            JSON.stringify(details, null, 2) + "\n",
          )
        }
        results.push(r)
      }
    }
  } finally {
    for (const adapter of pool.values()) adapter.stop()
  }
  output(results, o.json)
  if (cmd === "fixtures" && arg !== "run") {
    if (results.some(r => r.status !== "passed")) process.exitCode = 1
    else if (arg === "generate" && !o.id) writeReference(refs[pairs[0][0]])
  }
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 2
})
