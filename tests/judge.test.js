import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { RULES } from "../generators/format-rules.js"
import { PROFILES } from "../generators/random.js"
import { randomRuns, sharedWith, summarize } from "../runner/judge.js"
import { read, root } from "../runner/schema.js"

const passed = { id: "a", status: "passed" }
const failed = { id: "b", status: "failed", reproduce: "./automerge-eval run --id b", error: "wrong", path: "end/state/k", actual: 1 }
const rules = (found = {}) => new Map(RULES.map(({ id }) => [id, found[id] ?? []]))
const report = (changes) =>
  summarize({
    missing: [],
    without: [],
    layers: [["Scenarios", [passed]]],
    rules: rules(),
    referenceRules: rules(),
    shared: () => false,
    ...changes,
  })

test("a missing capability fails unless it is accepted, and the verdict still names it", () => {
  assert.equal(report().passed, true)
  assert.match(report().text, /Verdict: passes$/)
  const gap = report({ missing: ["sync@1"] })
  assert.equal(gap.passed, false)
  assert.match(gap.text, /--without sync@1/)
  const accepted = report({ missing: ["sync@1"], without: ["sync@1"] })
  assert.equal(accepted.passed, true)
  assert.match(accepted.text, /Verdict: passes, without sync@1$/)
})

test("one failure or a layer where nothing passed fails the candidate", () => {
  const one = report({ layers: [["Scenarios", [passed, failed]]] })
  assert.equal(one.passed, false)
  assert.match(one.text, /`\.\/automerge-eval run --id b`: wrong/)
  assert.equal(report({ layers: [["Scenarios", [{ id: "a", status: "unsupported" }]]] }).passed, false)
})

test("only the reference's own wrong answer is excused", () => {
  const shared = sharedWith([{ ...failed, status: "expected-failure" }])
  const same = report({ layers: [["Scenarios", [passed, failed]]], shared })
  assert.equal(same.passed, true)
  assert.match(same.text, /not counted: `b`/)
  assert.equal(shared({ ...failed, actual: 2 }), false)
  assert.equal(shared({ ...failed, status: "infrastructure-error" }), false)
  assert.equal(shared({ ...failed, id: "c" }), false)
})

test("a format rule fails the candidate only where the reference follows it", () => {
  const id = RULES.find((r) => r.level !== "should").id
  const broken = rules({ [id]: [{ name: "a file", difference: "accepts" }] })
  assert.equal(report({ rules: broken }).passed, false)
  assert.equal(report({ rules: broken, referenceRules: broken }).passed, true)
  const unfinished = report({ rules: Error("missing document") })
  assert.equal(unfinished.passed, false)
  assert.match(unfinished.text, /Format rules: missing document/)
})

test("random schedules cover every profile but graphemes, and exchange with the reference both ways", () => {
  const runs = randomRuns("candidate", 7, 3).map((args) => args.join(" "))
  for (const profile of PROFILES)
    assert.equal(runs.some((r) => r.includes("--profile " + profile + " ")), profile !== "graphemes", profile)
  assert.ok(runs.some((r) => r.includes("--profile long --seed 7 --count 1 ")))
  assert.ok(runs.some((r) => r.includes("--profile limits --seed 7 --count 3 ")))
  for (const profile of ["sync", "rich", "incremental", "transfer", "limits", "long", "values", "pastvalues"]) {
    const own = runs.filter((r) => r.includes("--profile " + profile + " "))
    assert.ok(own.some((r) => r.includes("--pair candidate,rust")), profile)
    assert.ok(own.some((r) => r.includes("--pair rust,candidate")), profile)
  }
})

test("the command passes Rust and fails an adapter that supports nothing", () => {
  const dir = mkdtempSync(tmpdir() + "/judge-")
  const script = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>
    console.log(JSON.stringify({ok:JSON.parse(line).op==="hello"?{version:"1",protocol:2,capabilities:[]}:null})))`
  const manifest = read(root + "versions.json")
  manifest.adapters.nothing = { command: [process.execPath, "--input-type=commonjs", "-e", script], version: "1" }
  writeFileSync(dir + "/versions.json", JSON.stringify(manifest))
  const judge = (...args) =>
    spawnSync(process.execPath, ["automerge-eval", "judge", "--seed", "1", "--count", "1", "--manifest", dir + "/versions.json", ...args], {
      cwd: root,
      encoding: "utf8",
    })
  const rust = judge("--adapter", "rust")
  assert.equal(rust.status, 0, rust.stdout + rust.stderr)
  const nothing = judge("--adapter", "nothing")
  assert.equal(nothing.status, 1, nothing.stderr)
  assert.match(nothing.stdout, /Scenarios: nothing passed/)
  assert.match(nothing.stdout, /Verdict: does not pass/)
  assert.equal(judge().status, 2)
  assert.equal(judge("--adapter", "rust", "--without", "typo@1").status, 2)
})
