// Judge one implementation with every layer: scenarios, fixtures, interop, random schedules and format
// rules. No layer is enough alone. An adapter that only agrees with itself passes the scenarios, and
// one that supports nothing fails none of them. The current Rust release is the reference.
import { randomInt } from "node:crypto"
import { availableParallelism } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { generate, PROFILES } from "../generators/random.js"
import { RULES } from "../generators/format-rules.js"
import { Adapter } from "./adapter.js"
import { check } from "./format-results.js"
import { runSuite } from "./results.js"
import { labelOf } from "./schema.js"

const REFERENCE = "rust"
const SHOWN = 10
const bad = (r) => ["failed", "infrastructure-error"].includes(r.status)

async function pooled(jobs, limit) {
  const results = []
  let next = 0
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++
      results[i] = await jobs[i]()
    }
  }
  await Promise.all(Array.from({ length: limit }, worker))
  return results
}

// The commands that make up the random layer. Schedules that exchange files or messages pair the
// candidate with the reference, both ways. Where a schedule doesn't predict its own results, the
// reference judges them. It can't judge spans, because implementations may choose different edits.
// Rust fails graphemes itself (automerge/automerge#1840), so leave that out.
export function randomRuns(name, seed, count) {
  return PROFILES.filter((p) => p !== "graphemes").flatMap((profile) => {
    // A long schedule takes many times as long as any other.
    const n = profile === "long" ? Math.ceil(count / 10) : count
    const base = ["generate", "--profile", profile, "--seed", String(seed), "--count", String(n)]
    const unmodelled = ["core", "seq", "history", "rich", "marks"].includes(profile)
    const oracle = unmodelled ? ["--oracle", REFERENCE] : []
    const pairs =
      generate(0, { profile }).category === "interop"
        ? [["--pair", name + "," + REFERENCE], ["--pair", REFERENCE + "," + name]]
        : [["--adapter", name]]
    const keys = unmodelled || profile === "spans" ? [[], ["--disjoint"]] : [[]]
    return keys.flatMap((k) => pairs.map((p) => [...base, ...k, ...p, ...oracle]))
  })
}

// A candidate may share a bug that the reference is known to have. It must be the same wrong answer.
export function sharedWith(reference) {
  const known = new Map(reference.filter((r) => r.status === "expected-failure").map((r) => [r.id, r]))
  const answer = ({ path, actual, error }) => ({ path, actual, error })
  return (r) => r.status === "failed" && known.has(r.id) && isDeepStrictEqual(answer(r), answer(known.get(r.id)))
}

export function summarize({ missing, without, layers, rules, referenceRules, shared }) {
  const lines = []
  const problems = []
  const unexpected = missing.filter((c) => !without.includes(c))
  lines.push("* Capabilities: " + (missing.length ? "missing " + missing.join(", ") : "all"))
  if (unexpected.length)
    problems.push("Missing " + unexpected.join(", ") + ". To accept that, add --without " + unexpected.join(","))
  const same = []
  for (const [title, results] of layers) {
    const [passed, failed, excused, known, unsupported] = [
      results.filter((r) => r.status === "passed"),
      results.filter((r) => bad(r) && !shared(r)),
      results.filter((r) => bad(r) && shared(r)),
      results.filter((r) => r.status === "expected-failure"),
      results.filter((r) => r.status === "unsupported"),
    ]
    same.push(...excused.map((r) => "`" + r.id + "`"))
    lines.push(
      "* " + title + ": " +
        [
          passed.length + " passed",
          failed.length && failed.length + " failed",
          excused.length && excused.length + " wrong in the same way as the reference",
          known.length && known.length + " known failure" + (known.length === 1 ? "" : "s"),
          unsupported.length && unsupported.length + " unsupported",
        ].filter(Boolean).join(", "),
    )
    if (!passed.length) problems.push(title + ": nothing passed, so this layer shows nothing")
    for (const r of failed.slice(0, SHOWN))
      problems.push("`" + r.reproduce + "`: " + (r.reason ?? r.error ?? r.status).replaceAll(/\s+/g, " "))
    if (failed.length > SHOWN) problems.push(title + ": " + (failed.length - SHOWN) + " more")
  }
  // The draft gives way to the reference, so only a break that the reference doesn't share counts.
  if (rules instanceof Error) {
    lines.push("* Format rules: not checked")
    problems.push("Format rules: " + rules.message)
  } else {
    let followed = 0
    for (const { id, level } of RULES) {
      const found = rules.get(id)
      if (!found.length) followed++
      const own = found.filter((f) => !referenceRules.get(id).some((g) => isDeepStrictEqual(f, g)))
      if (own.length && level !== "should")
        problems.push("Format rule `" + id + "`: " + own.map((f) => f.name + ": " + f.difference).join("; "))
    }
    lines.push("* Format rules: " + followed + " of " + RULES.length + " followed")
  }
  if (same.length) lines.push("", "Wrong in the same way as the reference, so not counted: " + same.join(", "))
  if (problems.length) lines.push("", "Problems:", "", ...problems.map((p) => "* " + p))
  const gaps = missing.length ? ", without " + missing.join(", ") : ""
  lines.push("", problems.length ? "Verdict: does not pass" : "Verdict: passes" + gaps)
  return { text: lines.join("\n"), passed: !problems.length }
}

export async function judge(manifest, name, { file, seed, count = 50, without = [] }) {
  const all = { ...manifest.adapters, ...manifest.builds }
  for (const n of [name, REFERENCE]) if (!Object.hasOwn(all, n)) throw Error("the manifest has no adapter " + n)
  seed ??= randomInt(2 ** 31 - count)
  const capabilities = async (n) => {
    const adapter = new Adapter(all[n])
    try {
      return (await adapter.hello()).capabilities
    } finally {
      adapter.stop()
    }
  }
  const [own, wanted] = await Promise.all([capabilities(name), capabilities(REFERENCE)])
  const unknown = without.filter((c) => !wanted.includes(c))
  if (unknown.length) throw Error("unknown capability in --without: " + unknown.join(", "))

  const selected = file ? ["--manifest", file] : []
  const run = (...args) => () => runSuite([...args, ...selected])
  const pairs = [[name, name], [name, REFERENCE], [REFERENCE, name]].map((p) => p.join(","))
  const random = [...new Map(randomRuns(name, seed, count).map((args) => [args.join(), run(...args)])).values()]
  const [rules, referenceRules, reference, scenarios, fixtures, ...rest] = await pooled(
    [
      // An unfinished candidate may not get through this. Report that beside the other layers.
      () => check(all[name]).catch((e) => e),
      () => check(all[REFERENCE]),
      run("run", "--adapter", REFERENCE),
      run("run", "--adapter", name),
      run("fixtures", "run", "--adapter", name, "--oracle", REFERENCE),
      ...[...new Set(pairs)].map((p) => run("interop", "--pair", p)),
      ...random,
    ],
    Math.max(1, Math.min(4, availableParallelism() - 1)),
  )
  const interop = rest.slice(0, rest.length - random.length).flat()
  const schedules = rest.slice(rest.length - random.length).flat()
  const { text, passed } = summarize({
    missing: wanted.filter((c) => !own.includes(c)),
    without,
    rules,
    referenceRules,
    shared: sharedWith(reference),
    layers: [["Scenarios", scenarios], ["Fixtures", fixtures], ["Interop", interop], ["Random schedules", schedules]],
  })
  const label = (n) => labelOf(manifest, all[n].family ?? n) + " " + all[n].version
  const title = label(name) + ", judged against " + label(REFERENCE) + " with random seeds from " + seed + ", " + count + " per profile"
  return { text: title + "\n\n" + text, passed }
}
