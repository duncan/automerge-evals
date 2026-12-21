import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { Adapter } from "../runner/adapter.js"
import { compare, checkHistory, evaluate, Difference } from "../runner/evaluate.js"
import { read, root, validate, validateScenario } from "../runner/schema.js"
import { generate } from "../generators/random.js"

const example = () => read(root + "scenarios/core/map-lifecycle.json")
const obs = {
  state: { a: { int: "-4" } },
  objects: {},
  conflicts: {},
  heads: ["b".repeat(64)],
  graph: { ["a".repeat(64)]: [], ["b".repeat(64)]: ["a".repeat(64)] },
}

// A deliberately incorrect protocol peer for runner tests only.
async function probe(s, observation = obs, caps = ["core@1"], version = "test") {
  const script = `
    const rl=require("node:readline").createInterface({input:process.stdin})
    rl.on("line",line=>{
      const {op}=JSON.parse(line)
      const ok=op==="hello"?{version:"test",protocol:1,capabilities:${JSON.stringify(caps)}}:
        op==="inspect"?${JSON.stringify(observation)}:null
      console.log(JSON.stringify({ok}))
    })`
  const a = new Adapter({
    version,
    command: [process.execPath, "--input-type=commonjs", "-e", script],
  })
  try {
    return await evaluate(validateScenario(s), ["wrong"], new Map([["wrong", a]]))
  } finally {
    a.stop()
  }
}

test("wrong type is a semantic failure with a checkpoint and diff", async () => {
  const r = await probe(example(), { ...obs, state: { a: { str: "-4" } } })
  assert.equal(r.status, "failed")
  assert.equal(r.step, 4)
  assert.equal(r.path, "end/state/a/int")
  assert.deepEqual(r.expected, { int: "-4" })
  assert.deepEqual(r.actual, { str: "-4" })
})
test("malformed observations and version drift are infrastructure errors", async () => {
  assert.equal((await probe(example(), { state: {} })).status, "infrastructure-error")
  assert.equal((await probe(example(), obs, ["core@1"], "other")).status, "infrastructure-error")
})
test("a missing capability and a skip are distinct from a pass", async () => {
  assert.equal((await probe(example(), obs, [])).status, "unsupported")
  assert.equal((await probe({ ...example(), skip: "pending decision" })).status, "skipped")
})
test("expected failures match only the recorded path and fail on unexpected pass", async () => {
  const s = {
    ...example(),
    xfail: { wrong: { path: "end/state/a/int", reason: "example discrepancy" } },
  }
  assert.equal((await probe(s, { ...obs, state: { a: { int: "4" } } })).status, "expected-failure")
  assert.equal((await probe(s, { ...obs, state: {} })).status, "failed")
  assert.equal((await probe(s)).status, "failed")
})
test("same checkpoint detects a dropped conflict even with unchanged state", async () => {
  const s = example()
  s.requires.push("conflicts@1")
  s.steps.push({ op: "check", doc: "a", as: "again", same: "end" })
  let calls = 0
  const adapter = {
    hello: async () => ({ capabilities: s.requires }),
    send: async (r) => {
      if (r.op === "inspect")
        return calls++
          ? obs
          : { ...obs, conflicts: { "/a": { "1@aa": { int: "-4" }, "1@bb": { int: "2" } } } }
    },
  }
  const r = await evaluate(s, ["bad"], new Map([["bad", adapter]]))
  assert.equal(r.status, "failed")
  assert.match(r.path, /conflicts/)
})
test("missing dependencies, wrong heads and cyclic graphs fail", () => {
  checkHistory(obs)
  for (const graph of [{ a: ["b"] }, { a: [], b: [] }, { a: ["b"], b: ["c"], c: ["b"] }])
    assert.throws(() => checkHistory({ heads: ["a"], graph }), Difference)
})
test("identity and DAG differences cannot hide behind equal state", () => {
  for (const changed of [{ objects: { "/x": "1@aa" } }, { graph: {} }, { heads: [] }])
    assert.throws(() => compare(obs, { ...obs, ...changed }), Difference)
  compare({ x: 1, y: 2 }, { y: 2, x: 1 })
})
test("schema rejects malformed scalars, wrong wire types and unknown fields", () => {
  for (const v of [
    { int: 1 },
    { int: "01" },
    { uint: "-1" },
    { str: "x", text: "x" },
    { bytes: "0" },
    { f64: "0.1" },
  ])
    assert.throws(() => validate("value", v))
  assert.throws(() => validate("reply", { ok: null, error: "oops" }))
  assert.throws(() => validate("request", { op: "changes", doc: "a", since: ["not a hash"] }))
  assert.throws(() => validateScenario({ ...example(), extra: 0 }))
})
test("semantic validation checks references, actor uniqueness, capabilities and ranges", () => {
  for (const step of [
    { op: "create", actor: "aa", doc: "b" },
    { op: "merge", doc: "a", from: "missing" },
    { op: "check", doc: "a", as: "bad", same: "later" },
    { op: "save", doc: "a", as: "bytes" },
    { op: "edit", doc: "a", do: [["put", ["k"], { int: "9223372036854775808" }]] },
    { op: "edit", doc: "a", do: [["put", ["k"], { str: "\ud800" }]] },
  ]) {
    const s = example()
    s.steps.push(step)
    assert.throws(() => validateScenario(s))
  }
})
test("seeds reproduce valid schedules", () => {
  assert.deepEqual(generate(42), generate(42))
  assert.notDeepEqual(generate(42).steps, generate(43).steps)
  for (let i = 0; i < 100; i++) validateScenario(generate(i))
})
test("report comparison ignores version labels and catches different graphs", () => {
  const dir = mkdtempSync(tmpdir() + "/automerge-eval-")
  const write = (file, version, value) =>
    writeFileSync(
      dir + "/" + file,
      JSON.stringify({
        format: 1,
        results: [
          {
            id: "test",
            adapters: ["a"],
            versions: [version],
            observations: { end: value },
            status: "passed",
          },
        ],
      }),
    )
  const diff = () =>
    spawnSync(process.execPath, [root + "automerge-eval", "compare", dir + "/a", dir + "/b"], {
      encoding: "utf8",
    })
  write("a", "old", obs)
  write("b", "new", obs)
  assert.equal(diff().status, 0)
  write("b", "new", { ...obs, graph: {} })
  assert.equal(diff().status, 1)
  assert.match(diff().stdout, /graph/)
})

test("all selects platform-compatible adapters and explicit selection stays explicit", () => {
  const dir = mkdtempSync(tmpdir() + "/automerge-platform-")
  const manifest = dir + "/manifest.json"
  const scenario = dir + "/case.json"
  const entry = { command: [process.execPath, "-e", ""], version: "test" }
  const adapters = {
    common: entry,
    local: { ...entry, platforms: [process.platform] },
    other: { ...entry, platforms: ["other"] },
  }
  writeFileSync(manifest, JSON.stringify({ protocol: 1, adapters }))
  writeFileSync(scenario, JSON.stringify({ ...example(), skip: "test selection only" }))
  const names = (...args) => {
    const run = spawnSync(process.execPath, [
      root + "automerge-eval", "replay", scenario, "--manifest", manifest, "--json", ...args,
    ], { encoding: "utf8" })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout).results.flatMap(r => r.adapters)
  }
  assert.deepEqual(names("--all"), ["common", "local"])
  assert.deepEqual(names("--adapter", "other"), ["other"])
})

test("SwiftPM lock matches the upstream release in the adapter manifest", () => {
  const swift = read(root + "versions.json").adapters.swift
  const { pins } = read(root + "adapters/swift/Package.resolved")
  const pin = pins.find(p => p.identity === "automerge-swift")
  assert.equal(pin.location, "https://github.com/automerge/automerge-swift.git")
  assert.equal(pin.state.revision, swift.revision)
  assert.equal(pin.state.version, swift.version)
})

test("disjoint schedules isolate scalar writes and retain the original invariant checks", () => {
  for (let seed = 42; seed < 142; seed++) {
    const original = generate(seed)
    const separate = validateScenario(generate(seed, { disjoint: true }))
    assert.equal(separate.id, "disjoint-" + seed)
    assert.ok(original.requires.includes("conflicts@1"))
    assert.ok(!separate.requires.includes("conflicts@1"))
    const owners = new Map()
    for (const step of separate.steps) {
      for (const [op, [key]] of step.do ?? []) {
        if (op !== "put" || !key.startsWith("k")) continue
        if (!owners.has(key)) owners.set(key, step.doc)
        assert.equal(owners.get(key), step.doc)
      }
    }
    const checks = s => s.steps.filter(step => step.op === "check")
    assert.deepEqual(checks(separate), checks(original))
  }
})
