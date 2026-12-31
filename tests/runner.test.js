import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, writeFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { changeBody, changeHash, chunk } from "../runner/format.js"
import { Adapter, describeCrash, eachLine } from "../runner/adapter.js"
import {
  compare,
  compareWithOracle,
  checkHistory,
  causalOrder,
  canonicalMarks,
  canonicalSpans,
  evaluate,
  evaluateWithOracle,
  extractConflictValues,
  Difference,
} from "../runner/evaluate.js"
import { read, root, validate, compact, validateScenario } from "../runner/schema.js"
import { Candidates, valueOf } from "../generators/conflicts.js"
import { CURSOR_PROFILES, Sequence } from "../generators/cursors.js"
import { generate, MODELLED, PROFILES } from "../generators/random.js"
import { shrinkScenario } from "../runner/shrink.js"
import { verifyCoverageReport } from "./check-coverage.js"

const example = () => validateScenario(read(root + "scenarios/core/map-lifecycle.json"))
const obs = {
  state: { a: { int: "-4" } },
  objects: {},
  conflicts: {},
  heads: ["b".repeat(64)],
  graph: { ["a".repeat(64)]: [], ["b".repeat(64)]: ["a".repeat(64)] },
  actors: { ["a".repeat(64)]: "aa", ["b".repeat(64)]: "aa" },
}

// A deliberately incorrect protocol peer for runner tests only.
async function probe(s, observation = obs, caps = ["core@1"], version = "test") {
  const script = `
    const rl=require("node:readline").createInterface({input:process.stdin})
    rl.on("line",line=>{
      const {op}=JSON.parse(line)
      const ok=op==="hello"?{version:"test",protocol:2,capabilities:${JSON.stringify(caps)}}:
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
test("a crash or timeout ends only its own scenario", async () => {
  const script = `
    const rl=require("node:readline").createInterface({input:process.stdin})
    rl.on("line",line=>{
      const {op,do:edits}=JSON.parse(line)
      if(JSON.stringify(edits)?.includes("die")) process.exit(9)
      const ok=op==="hello"?{version:"test",protocol:2,capabilities:["core@1"]}:
        op==="inspect"?${JSON.stringify(obs)}:null
      console.log(JSON.stringify({ok}))
    })`
  const crashing = example()
  crashing.steps.splice(1, 0, { op: "edit", doc: "a", do: [["put", ["x"], { str: "die" }]] })
  const a = new Adapter({ version: "test", command: [process.execPath, "--input-type=commonjs", "-e", script] })
  const pool = new Map([["wrong", a]])
  const run = async (s) => await evaluate(validateScenario(s), ["wrong"], pool)
  try {
    assert.equal((await run(example())).status, "passed")
    for (let i = 0; i < 2; i++) {
      const crash = await run(crashing)
      assert.equal(crash.status, "infrastructure-error")
      assert.equal(crash.step, 2)
      assert.match(crash.error, /exited 9/)
      assert.equal(crash.basis, undefined)
      assert.equal((await run(example())).status, "passed")
    }
  } finally {
    a.stop()
  }
  // A closed adapter stays closed.
  assert.equal((await run(example())).status, "infrastructure-error")
})
test("an adapter that never answers hello is not restarted", async () => {
  const a = new Adapter({ version: "test", command: [process.execPath, "-e", "process.exit(3)"] })
  const { child } = a
  for (let i = 0; i < 2; i++) await assert.rejects(a.hello(), /exited 3|EPIPE/)
  assert.equal(a.child, child)
})
test("failures state why the expectation is required", async () => {
  const wrong = { ...obs, state: { a: { str: "-4" } } }
  const s = { ...example(), basis: "reference", source: "release 1" }
  let r = await probe(s, wrong)
  assert.deepEqual([r.basis, r.source], ["reference", "release 1"])
  // A check may state its own basis.
  const check = s.steps.findIndex((step) => step.op === "check")
  s.steps[check] = { ...s.steps[check], basis: "specified", source: "section 2" }
  r = await probe(s, wrong)
  assert.deepEqual([r.basis, r.source], ["specified", "section 2"])
  // A malformed history breaks an invariant even when the check cites something else.
  r = await probe(s, { ...obs, heads: ["a".repeat(64)] })
  assert.equal(r.status, "failed")
  assert.equal(r.basis, "invariant")
  assert.equal((await probe(example())).basis, undefined)
})
test("a missing capability and a skip are distinct from a pass", async () => {
  assert.equal((await probe(example(), obs, [])).status, "unsupported")
  assert.equal((await probe({ ...example(), skip: "pending decision" })).status, "skipped")
})
test("a step that must be refused fails when it is accepted, and a crash is not a refusal", async () => {
  const check = (as) => ({ op: "check", doc: "a", as, expect: { state: {} } })
  const steps = [
    { op: "edit", doc: "a", do: [["del", ["k"]]], rejects: true },
    { op: "apply", doc: "a", hex: ["00"], rejects: true },
    { op: "loadIncremental", doc: "a", hex: "00", rejects: true },
  ]
  const reply = {
    accepted: "console.log(JSON.stringify({ok:null}))",
    refused: 'console.log(JSON.stringify({error:"no"}))',
    crashed: "process.exit(9)",
  }
  const wanted = { accepted: "failed", refused: "passed", crashed: "infrastructure-error" }
  for (const step of steps)
    for (const [kind, act] of Object.entries(reply)) {
      const empty = { state: {}, objects: {}, conflicts: {}, heads: [], graph: {}, actors: {} }
      const script = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {op}=JSON.parse(line)
        if(op===${JSON.stringify(step.op)}) { ${act}; return }
        console.log(JSON.stringify({ok:op==="hello"?{version:"test",protocol:2,capabilities:["core@1","changes@1","incremental@1"]}:
          op==="inspect"?${JSON.stringify(empty)}:null}))})`
      const { requires, xfail, ...base } = example()
      const s = validateScenario({ ...base, steps: [{ op: "create", doc: "a", actor: "aa" }, step, check("after")] })
      const a = new Adapter({ version: "test", command: [process.execPath, "--input-type=commonjs", "-e", script] })
      try {
        const r = await evaluate(s, ["a"], new Map([["a", a]]))
        assert.equal(r.status, wanted[kind], step.op + " " + kind + ": " + r.error)
      } finally {
        a.stop()
      }
    }
})
test("smallerThan names an earlier message and compares sizes", () => {
  const s = read(root + "scenarios/sync/sync-saved-state-used.json")
  const at = s.steps.findIndex((x) => x.smallerThan)
  s.steps[at] = { ...s.steps[at], smallerThan: "state" }
  assert.throws(() => validateScenario(s), /missing send state/)
})
test("expected failures match only the recorded path and value, and fail on unexpected pass", async () => {
  const s = {
    ...example(),
    xfail: { wrong: { path: "end/state/a/int", actual: "4", reason: "example discrepancy" } },
  }
  assert.equal((await probe(s, { ...obs, state: { a: { int: "4" } } })).status, "expected-failure")
  // A different wrong value in the same place is another bug.
  const changed = await probe(s, { ...obs, state: { a: { int: "5" } } })
  assert.equal(changed.status, "failed")
  assert.equal(changed.reason, 'known failure changed from "4" to "5": example discrepancy')
  assert.equal((await probe(s, { ...obs, state: {} })).status, "failed")
  assert.equal((await probe(s)).status, "failed")
  delete s.xfail.wrong.actual
  assert.throws(() => validateScenario(s), /xfail/)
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
    assert.throws(() => checkHistory({ heads: ["a"], graph, actors: { a: "aa", b: "aa", c: "aa" } }), Difference)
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
test("scenario files list only the capabilities that their steps do not show", () => {
  const dir = root + "scenarios/"
  for (const file of readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".json"))) {
    const s = read(dir + file)
    assert.deepEqual(s.requires, compact(validateScenario(s)).requires, file)
  }
  const queued = { ...example(), requires: ["core@1", "queue@1"] }
  assert.deepEqual(validateScenario(queued).requires, ["core@1", "queue@1"])
  assert.deepEqual(compact(validateScenario(queued)).requires, ["queue@1"])
})
test("semantic validation checks references, actor uniqueness, capabilities and ranges", () => {
  for (const step of [
    { op: "create", actor: "aa", doc: "b" },
    { op: "merge", doc: "a", from: "missing" },
    { op: "check", doc: "a", as: "bad", same: "later" },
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
test("nearby seeds vary the first replica's schedule", () => {
  for (const profile of PROFILES) {
    // These have no step that marks a round. Their own tests check that they vary.
    if (["patches", "incremental", "limits", "wide", "long"].includes(profile)) continue
    const rounds = MODELLED.includes(profile)
    const lengths = new Map()
    for (let seed = 42; seed < 142; seed++) {
      const { steps } = generate(seed, { profile })
      // The cursor profiles make one cursor per round and spread the rounds over all replicas.
      // The sync profile varies the edits before its first connection.
      if (profile === "sync") steps.splice(steps.findIndex((s) => s.op === "connect"))
      // The conflicts profile saves once per round, and twice at the end.
      const counted = { sync: "edit", conflicts: "save", values: "fork", pastvalues: "fork" }[profile] ?? (rounds ? "cursor" : "edit")
      const edits = steps.filter((s) => s.op === counted && (counted !== "edit" || s.doc === "a"))
      lengths.set(edits.length, (lengths.get(edits.length) ?? 0) + 1)
    }
    // Each of the four lengths should appear about 25 times in 100 seeds.
    assert.equal(lengths.size, rounds ? 3 : 4, profile)
    for (const n of lengths.values()) assert.ok(n >= 10, profile + " " + [...lengths])
  }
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
  writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters }))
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
    assert.equal(separate.id, "disjoint-rich-" + seed)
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
    // The two make different random edits, so only the counter's total may differ.
    const checks = s => s.steps.filter(step => step.op === "check").map(({ expect, ...step }) => ({ ...step, expects: Object.keys(expect ?? {}) }))
    assert.deepEqual(checks(separate), checks(original))
  }
})

test("elements inside a text need their own capability, and a literal sync message needs a connection", () => {
  const { requires, xfail, ...base } = example()
  const needs = (steps) => validateScenario({ ...base, steps: [...steps, { op: "check", doc: "a", as: "end", expect: { headCount: 1 } }] }).requires
  const text = [
    { op: "create", doc: "a", actor: "aa" },
    { op: "edit", doc: "a", do: [["put", ["t"], { text: "" }], ["put", ["l"], { list: [] }]] },
  ]
  const insert = (key) => ({ op: "edit", doc: "a", do: [["insert", [key, 0], { str: "ab" }]] })
  assert.ok(needs([...text, insert("t")]).includes("text-elements@1"))
  assert.ok(!needs([...text, insert("l")]).includes("text-elements@1"))
  const peers = [
    { op: "create", doc: "a", actor: "aa" },
    { op: "create", doc: "b", actor: "bb" },
  ]
  const receive = { op: "receive", doc: "a", peer: "b", hex: "4200000000" }
  const connect = [["a", "b"], ["b", "a"]].map(([doc, peer]) => ({ op: "connect", doc, peer }))
  assert.ok(needs([...peers, ...connect, receive]).includes("sync@1"))
  assert.throws(() => needs([...peers, receive]), /not connected/)
})

test("authors, dates, units, read-only sync, rescues and cursor bytes need their own capabilities", () => {
  const scenario = (steps, category = "history") => ({
    format: 1, id: "x", category, description: "x", basis: "invariant", source: "test", steps,
  })
  const create = (doc, actor, fields) => ({ op: "create", doc, actor, ...fields })
  const edit = (fields) => ({ op: "edit", doc: "a", do: [["put", ["t"], { text: "ab" }]], ...fields })
  const check = (fields) => ({ op: "check", doc: "a", as: "end", ...fields })
  const cursor = (fields) => ({ op: "cursor", doc: "a", path: ["t"], index: 0, as: "c", ...fields })
  const peers = (fields) => [create("a", "aa"), create("b", "bb"), { op: "connect", doc: "a", peer: "b", ...fields }, { op: "connect", doc: "b", peer: "a" }]
  const own = ["metadata@1", "authors@1", "read-only-sync@1", "read-only-switch@1", "start-cursors@1", "cursor-bytes@1",
    "replace-block@1", "missing-changes@1", "rescue@1", "utf8@1", "utf16@1", "grapheme@1", "numeric64@1"]
  // Every scenario needs an assertion.
  const last = { op: "check", doc: "a", as: "last", expect: { state: {} } }
  const needs = (...steps) => validateScenario(scenario([...steps, last])).requires.filter((c) => own.includes(c))
  const a = create("a", "aa")
  const saved = [a, edit(), { op: "save", doc: "a", as: "file" }]
  for (const [expected, ...steps] of [
    [[], a, edit(), check()],
    [["metadata@1"], a, edit({ message: "" })],
    [["metadata@1"], a, edit({ time: "5" })],
    [["metadata@1", "numeric64@1"], a, edit({ time: "9223372036854775807" })],
    [["metadata@1"], a, edit(), check({ expect: { metadata: { "1@aa": { time: "0" } } } })],
    [["authors@1", "metadata@1"], a, edit(), check({ expect: { metadata: { "1@aa": { time: "0", author: "a1" } } } })],
    [["authors@1"], create("a", "aa", { author: "a1" })],
    [["authors@1"], a, { op: "fork", doc: "b", from: "a", actor: "bb", author: "a1" }],
    ...["utf8", "utf16", "grapheme"].map((unit) => [[unit + "@1"], create("a", "aa", { unit }), edit()]),
    [["start-cursors@1"], a, edit(), cursor({ index: "start" })],
    [["cursor-bytes@1"], a, edit(), cursor({ bytes: true })],
    [["cursor-bytes@1"], a, edit(), { op: "position", doc: "a", path: ["t"], hex: "0101", expect: 0, as: "p" }],
    [["replace-block@1"], a, edit(), edit({ do: [["replaceBlock", ["t"], 0, {}]] })],
    [["missing-changes@1"], ...saved, { op: "load", doc: "b", actor: "bb", data: "file", allowMissing: true }],
    [["rescue@1"], ...saved, { op: "rescue", doc: "b", actor: "bb", data: "file" }],
    [["read-only-sync@1"], ...peers({ readOnly: true }), { op: "sync", doc: "a", peer: "b" }],
    [["read-only-switch@1"], ...peers(), { op: "setReadOnly", doc: "a", peer: "b", value: true }],
  ])
    assert.deepEqual(needs(...steps), expected, JSON.stringify(steps))
  for (const [error, ...steps] of [
    [/out of range time/, a, edit({ time: "9223372036854775808" })],
    [/not connected/, a, create("b", "bb"), { op: "setReadOnly", doc: "a", peer: "b", value: true }],
    [/unknown document b/, ...saved, { op: "rescue", doc: "b", actor: "bb", data: "file", rejects: true }, check({ doc: "b" })],
    [/missing saved bytes/, a, { op: "rescue", doc: "b", actor: "bb", data: "file" }],
    [/cannot count graphemes/, create("a", "aa", { unit: "grapheme" }), check({ as: "one" }), edit({ patches: "one" })],
    [/./, a, edit({ time: "1.5" })],
    [/./, create("a", "aa", { unit: "words" })],
    [/./, create("a", "aa", { author: "xyz" })],
    [/./, a, edit(), check({ expect: { metadata: { "aa": { time: "0" } } } })],
    [/./, a, edit(), check({ expect: { metadata: { "1@aa": { message: "no time" } } } })],
  ])
    assert.throws(() => needs(...steps), error, JSON.stringify(steps))
})

test("a wrong message, date or author fails, and an adapter that reports none is caught", async () => {
  const one = { op: "edit", doc: "a", message: "one", time: "5", do: [["put", ["k"], { int: "1" }]] }
  const expect = { metadata: { "1@aa": { time: "5", message: "one", author: "a1" } } }
  const s = validateScenario({
    format: 1, id: "x", category: "history", description: "x", basis: "invariant", source: "test",
    steps: [{ op: "create", doc: "a", actor: "aa", author: "a1" }, one, { op: "check", doc: "a", as: "end", expect }],
  })
  const hash = "a".repeat(64)
  const run = async (metadata) => {
    const sent = []
    const observation = {
      state: { k: { int: "1" } }, objects: {}, conflicts: {}, heads: [hash], graph: { [hash]: [] }, actors: { [hash]: "aa" }, metadata,
    }
    const fake = {
      version: "1",
      hello: async () => ({ capabilities: s.requires }),
      send: async (r) => (sent.push(r), r.op === "inspect" ? observation : null),
    }
    return { sent, ...(await evaluate(s, ["fake"], new Map([["fake", fake]]))) }
  }
  const right = expect.metadata["1@aa"]
  const good = await run({ [hash]: right })
  assert.equal(good.status, "passed", good.error)
  assert.deepEqual(good.sent.slice(1, 3), [s.steps[0], one])
  for (const metadata of [undefined, {}, { [hash]: { ...right, time: "6" } }, { [hash]: { ...right, message: "two" } }, { [hash]: { time: "5", message: "one" } }])
    assert.equal((await run(metadata)).status, "failed", JSON.stringify(metadata))
})

test("saves can be compared, and an edit's patches need their own capability", () => {
  const { requires, xfail, ...base } = example()
  const create = { op: "create", doc: "a", actor: "aa" }
  const check = (as) => ({ op: "check", doc: "a", as, expect: { state: {} } })
  const edit = (more) => ({ op: "edit", doc: "a", do: [["put", ["k"], { null: null }]], ...more })
  const needs = (...steps) => validateScenario({ ...base, steps: [create, ...steps, check("end")] }).requires
  const watched = needs(check("before"), edit({ patches: "before" }))
  assert.ok(watched.includes("edit-patches@1") && !watched.includes("patches@1"))
  assert.throws(() => needs(check("before"), edit(), edit({ patches: "before" })), /as it is before this step/)
  assert.throws(() => needs(check("before"), edit({ patches: "before", at: "before" })), /cannot report patches/)
  const save = (as, same) => ({ op: "save", doc: "a", as, ...(same && { same }) })
  needs(save("one"), save("two", "one"))
  assert.throws(() => needs(save("two", "one")), /missing save one/)
})

test("a save that differs from the one it names fails", async () => {
  const empty = { state: {}, objects: {}, conflicts: {}, heads: [], graph: {}, actors: {} }
  const { requires, xfail, ...base } = example()
  const save = (as, same) => ({ op: "save", doc: "a", as, ...(same && { same }) })
  const steps = [{ op: "create", doc: "a", actor: "aa" }, save("one"), save("two", "one"), { op: "check", doc: "a", as: "end", expect: { state: {} } }]
  for (const [bytes, status] of [['"00"', "passed"], ['"0"+n++', "failed"]]) {
    const script = `let n=0;require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const {op}=JSON.parse(line)
      console.log(JSON.stringify({ok:op==="hello"?{version:"test",protocol:2,capabilities:["core@1","binary@1"]}:
        op==="inspect"?${JSON.stringify(empty)}:op==="save"?${bytes}:null}))})`
    const a = new Adapter({ version: "test", command: [process.execPath, "--input-type=commonjs", "-e", script] })
    try {
      const r = await evaluate(validateScenario({ ...base, steps }), ["a"], new Map([["a", a]]))
      assert.equal(r.status, status, r.error)
      if (status === "failed") assert.equal(r.path, "two/same")
    } finally {
      a.stop()
    }
  }
})

test("an edit at a checkpoint needs its own capability and reads its paths as they were then", () => {
  const { requires, xfail, ...base } = example()
  const needs = (...steps) => validateScenario({ ...base, steps: [{ op: "create", doc: "a", actor: "aa" }, ...steps, check("end")] }).requires
  const check = (as) => ({ op: "check", doc: "a", as, expect: { headCount: 1 } })
  const edit = (mutation, at) => ({ op: "edit", doc: "a", do: [mutation], ...(at && { at }) })
  const text = edit(["put", ["x"], { text: "" }])
  const list = edit(["put", ["x"], { list: [] }])
  const insert = ["insert", ["x", 0], { str: "ab" }]
  assert.ok(!needs(text, check("then"), edit(insert)).includes("edit-at@1"))
  // x is a text at the checkpoint and a list now, so only the past edit goes inside a text.
  const past = needs(text, check("then"), list, edit(insert, "then"))
  assert.ok(past.includes("edit-at@1") && past.includes("text-elements@1") && !past.includes("history@1"))
  assert.ok(!needs(text, check("then"), list, edit(insert)).includes("text-elements@1"))
  // What a past edit adds is in the document afterwards.
  const added = edit(["put", ["y"], { text: "" }], "then")
  assert.ok(needs(check("then"), added, edit(["insert", ["y", 0], { str: "ab" }])).includes("text-elements@1"))
  assert.throws(() => needs(edit(insert, "missing")), /missing check missing/)
})

test("expected failure rejects match exact step and substring, never crashes", async () => {
  const script = `
    const rl=require("node:readline").createInterface({input:process.stdin})
    rl.on("line",line=>{
      const {op}=JSON.parse(line)
      if(op==="hello") console.log(JSON.stringify({ok:{version:"test",protocol:2,capabilities:["core@1"]}}))
      else if(op==="inspect") console.log(JSON.stringify({error:"boom: missing ops"}))
      else console.log(JSON.stringify({ok:null}))
    })`
  const run = async (xfail) => {
    const a = new Adapter({
      version: "test",
      command: [process.execPath, "--input-type=commonjs", "-e", script],
    })
    try {
      const s = { ...example(), xfail: { wrong: xfail } }
      return await evaluate(validateScenario(s), ["wrong"], new Map([["wrong", a]]))
    } finally {
      a.stop()
    }
  }
  assert.equal((await run({ step: 4, reject: "missing ops", reason: "known" })).status, "expected-failure")
  assert.equal((await run({ step: 3, reject: "missing ops", reason: "wrong step" })).status, "failed")
  assert.equal((await run({ step: 4, reject: "other", reason: "wrong text" })).status, "failed")
  // Never masks infrastructure errors (e.g. malformed observation)
  const bad = { ...example(), xfail: { wrong: { step: 4, reject: "invalid", reason: "no crash mask" } } }
  assert.equal((await probe(bad, { state: {} })).status, "infrastructure-error")
})

test("JavaScript adapter fails closed on float64 list encodings", async () => {
  const manifest = read(root + "versions.json")
  const js = new Adapter(manifest.adapters.javascript)
  try {
    await js.hello()
    await js.send({ op: "reset" })
    await js.send({ op: "create", doc: "a", actor: "aa" })
    await js.send({ op: "edit", doc: "a", do: [["put", ["l"], { list: [] }], ["insert", ["l", 0], { int: "0" }]] })
    await assert.rejects(() => js.send({ op: "inspect", doc: "a" }), /requires numeric64@1/)
  } finally {
    js.stop()
  }
})

test(
  "Rust adapter preserves document handles and rolls back on rejected edits",
  { skip: !existsSync(root + read(root + "versions.json").adapters.rust.command[0]) },
  async () => {
  const manifest = read(root + "versions.json")
  const rust = new Adapter(manifest.adapters.rust)
  try {
    await rust.hello()
    await rust.send({ op: "reset" })
    await rust.send({ op: "create", doc: "a", actor: "aa" })
    await rust.send({ op: "edit", doc: "a", do: [["put", ["x"], { int: "1" }]] })
    // Second mutation fails (missing path); first mutation must roll back and handle "a" must survive.
    await assert.rejects(
      () =>
        rust.send({
          op: "edit",
          doc: "a",
          do: [
            ["put", ["x"], { int: "99" }],
            ["put", ["missing", "y"], { int: "2" }],
          ],
        }),
      /missing path/,
    )
    const after = await rust.send({ op: "inspect", doc: "a" })
    assert.deepEqual(after.state, { x: { int: "1" } })
  } finally {
    rust.stop()
  }
})

test("oracle comparison ignores hash labels and redundant transitive edges, catches semantic drift", () => {
  const h1 = "1".repeat(64),
    h2 = "2".repeat(64),
    h3 = "3".repeat(64)
  const k1 = "a".repeat(64),
    k2 = "b".repeat(64),
    k3 = "c".repeat(64)
  // Linear chain h3 -> h2 -> h1 vs k3 -> [k2, k1], k2 -> [k1] (redundant transitive edge)
  const gA = { [h1]: [], [h2]: [h1], [h3]: [h2] }
  const gB = { [k1]: [], [k2]: [k1], [k3]: [k1, k2] }
  const chain = (...hashes) => Object.fromEntries(hashes.map((h) => [h, "aa"]))
  assert.deepEqual(causalOrder({ graph: gA, actors: chain(h1, h2, h3) }), {
    "1@aa": [],
    "2@aa": ["1@aa"],
    "3@aa": ["2@aa"],
  })
  // One actor's changes cannot fork
  const gFork = { [k1]: [], [k2]: [k1], [k3]: [k1] }
  assert.throws(() => causalOrder({ graph: gFork, actors: chain(k1, k2, k3) }), Difference)
  assert.throws(() => causalOrder({ graph: gA, actors: chain(h1, h2) }), Difference)

  const oA = { end: { state: { x: { int: "3" } }, objects: { "/m": "1@aa" }, conflicts: {}, heads: [h3], graph: gA, actors: chain(h1, h2, h3) } }
  const oB = { end: { state: { x: { int: "3" } }, objects: { "/m": "1@aa" }, conflicts: {}, heads: [k3], graph: gB, actors: chain(k1, k2, k3) } }
  compareWithOracle(oA, oB)

  // State mismatch fails
  assert.throws(
    () => compareWithOracle(oA, { end: { ...oB.end, state: { x: { int: "4" } } } }),
    (e) => e instanceof Difference && e.path === "oracle/end/state/x/int",
  )
  // Object ID mismatch fails (with RFC 6901 escaped key segment)
  assert.throws(
    () => compareWithOracle(oA, { end: { ...oB.end, objects: { "/m": "2@aa" } } }),
    (e) => e instanceof Difference && e.path === "oracle/end/objects/~1m",
  )
  // The same number of changes in a different causal order fails
  const h4 = "4".repeat(64),
    k4 = "d".repeat(64)
  const end = (o, graph, actors, head) => ({ end: { ...o.end, heads: [head], graph, actors } })
  const diamond = { [h1]: [], [h2]: [h1], [h3]: [h1], [h4]: [h2, h3] }
  const line = { [k1]: [], [k2]: [k1], [k3]: [k2], [k4]: [k3] }
  const differs = (e) => e instanceof Difference && e.path.startsWith("oracle/end/graph")
  assert.throws(
    () =>
      compareWithOracle(
        end(oA, diamond, { ...chain(h1, h2, h4), [h3]: "bb" }, h4),
        end(oB, line, { ...chain(k1, k2, k4), [k3]: "bb" }, k4),
      ),
    differs,
  )
  // So does the same shape with two writers' parts exchanged, which only actors reveal
  const [x, y] = [{ [h1]: [], [h2]: [h1], [h3]: [h1], [h4]: [h3] }, { [k1]: [], [k2]: [k1], [k3]: [k1], [k4]: [k3] }]
  const heads = (o, hs) => ({ end: { ...o.end, heads: hs } })
  assert.throws(
    () =>
      compareWithOracle(
        heads(end(oA, x, { [h1]: "aa", [h2]: "bb", [h3]: "cc", [h4]: "cc" }, h4), [h2, h4]),
        heads(end(oB, y, { [k1]: "aa", [k2]: "cc", [k3]: "bb", [k4]: "bb" }, k4), [k2, k4]),
      ),
    differs,
  )
})

test("CLI --oracle fails when candidate diverges semantically from oracle", () => {
  const dir = mkdtempSync(tmpdir() + "/automerge-oracle-")
  const manifest = dir + "/manifest.json"
  const peer = (val) =>
    `const rl=require("node:readline").createInterface({input:process.stdin});` +
    `rl.on("line",l=>{const {op}=JSON.parse(l);` +
    `const ok=op==="hello"?{version:"1",protocol:2,capabilities:["core@1"]}:` +
    `op==="inspect"?{state:{a:{int:${JSON.stringify(val)}}},objects:{},conflicts:{},heads:["${"a".repeat(64)}"],graph:{"${"a".repeat(64)}":[]},actors:{"${"a".repeat(64)}":"aa"}}:null;` +
    `console.log(JSON.stringify({ok}))})`
  const scenario = dir + "/case.json"
  writeFileSync(
    scenario,
    JSON.stringify({
      ...example(),
      steps: [
        { op: "create", doc: "a", actor: "aa" },
        { op: "check", doc: "a", as: "end", expect: { headCount: 1 } },
      ],
    }),
  )
  writeFileSync(
    manifest,
    JSON.stringify({
      protocol: 2,
      adapters: {
        oracle: { command: [process.execPath, "--input-type=commonjs", "-e", peer("1")], version: "1" },
        good: { command: [process.execPath, "--input-type=commonjs", "-e", peer("1")], version: "1" },
        bad: { command: [process.execPath, "--input-type=commonjs", "-e", peer("2")], version: "1" },
      },
    }),
  )
  const ok = spawnSync(
    process.execPath,
    [root + "automerge-eval", "replay", scenario, "--manifest", manifest, "--adapter", "good", "--oracle", "oracle", "--json"],
    { encoding: "utf8" },
  )
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(ok.stdout).summary.passed, 1)

  const fail = spawnSync(
    process.execPath,
    [root + "automerge-eval", "replay", scenario, "--manifest", manifest, "--adapter", "bad", "--oracle", "oracle", "--json"],
    { encoding: "utf8" },
  )
  assert.equal(fail.status, 1)
  const res = JSON.parse(fail.stdout).results[0]
  assert.equal(res.status, "failed")
  assert.equal(res.path, "oracle/end/state/a/int")
  assert.equal(res.basis, "reference")
  assert.match(res.source, /^oracle@/)
})

test("tiered generator profiles produce valid capability-gated schedules", () => {
  for (const profile of PROFILES) {
    for (const disjoint of MODELLED.includes(profile) ? [false] : [false, true]) {
      for (let seed = 42; seed < 52; seed++) {
        const s = validateScenario(generate(seed, { profile, disjoint }))
        if (profile === "core") {
          assert.ok(!s.requires.includes("list@1"))
          assert.ok(!s.requires.includes("binary@1"))
          assert.equal(s.requires.includes("conflicts@1"), !disjoint)
        }
        if (profile === "seq") {
          assert.ok(s.requires.includes("list@1") && s.requires.includes("text@1"))
          assert.ok(!s.requires.includes("history@1") && !s.requires.includes("binary@1"))
        }
        if (profile === "history") {
          assert.ok(s.requires.includes("history@1") && !s.requires.includes("binary@1"))
        }
        if (profile === "rich") {
          assert.ok(s.requires.includes("binary@1") && s.requires.includes("queue@1"))
        }
      }
    }
  }
})

test("pastvalues revisits both branches and the deletion at their exact heads after reload", () => {
  for (let seed = 42; seed < 142; seed++) {
    const current = validateScenario(generate(seed, { profile: "values" }))
    const s = validateScenario(generate(seed, { profile: "pastvalues" }))
    assert.equal(s.category, "interop")
    assert.deepEqual(current.steps, generate(seed, { profile: "values" }).steps)
    assert.deepEqual(s.steps, generate(seed, { profile: "pastvalues" }).steps)
    assert.equal(current.source, "generators/values.js v2 (values)")
    assert.equal(s.source, "generators/values.js v1 (pastvalues)")
    assert.deepEqual(s.requires, [...current.requires, "history@1"])
    const reload = s.steps.findIndex((step) => step.op === "load" && step.doc === "c")
    assert.equal(s.steps[reload].side, "reader")
    assert.deepEqual(s.steps.slice(0, reload - 1).filter((step) => !step.at), current.steps)
    const reads = s.steps.filter((step) => step.at)
    assert.deepEqual(reads.map(({ doc, at }) => [doc, at]), [
      ["a", "merged"], ["b", "merged"], ["a", "partial-b"], ["b", "partial-a"],
      ["a", "crossed"], ["b", "crossed"],
      ...["merged", "partial-a", "partial-b", "crossed", "resolved"].map((at) => ["c", at]),
    ])
    for (const step of reads) {
      const original = current.steps.find((x) => x.as === step.at)
      assert.equal(step.same, step.at)
      assert.deepEqual(step.expect, original.expect)
      assert.equal(step.basis ?? s.basis, "invariant")
    }
    assert.equal(s.steps.at(-1).same, "rewritten")
  }
})

test("pastvalues detects a reader losing historical candidates only after reload", async () => {
  const js = new Adapter(read(root + "versions.json").adapters.javascript)
  const send = js.send.bind(js)
  js.send = async (request) => {
    const reply = await send(request)
    // Simulate a binding with only a value-set API, correct until it reads the saved past.
    if (request.op === "hello") reply.capabilities = reply.capabilities.filter((c) => c !== "conflicts@1")
    if (request.op === "inspect") {
      reply.conflictValues = request.doc === "c" && request.at ? {} : extractConflictValues(reply)
      reply.conflicts = {}
    }
    return reply
  }
  try {
    const s = validateScenario(generate(42, { profile: "pastvalues" }))
    const result = await evaluate(s, ["javascript", "javascript"], new Map([["javascript", js]]))
    assert.equal(result.status, "failed")
    assert.match(result.path, /^c-at-merged\/conflictValues\//)
    assert.equal(result.basis, "invariant")
  } finally {
    js.stop()
  }
})

test("limits schedules reach the largest values that their adapters hold", () => {
  const values = (profile) => {
    const found = new Set()
    for (let seed = 0; seed < 60; seed++) {
      const s = validateScenario(generate(seed, { profile }))
      assert.equal(s.requires.includes("numeric64@1"), profile === "wide", profile + " " + seed)
      for (const step of s.steps) JSON.stringify([step.do, step.expect], (tag, v) => (typeof v === "string" && found.add(tag + " " + v), v))
    }
    return found
  }
  const limits = values("limits")
  for (const v of ["int 9007199254740990", "int -9007199254740991", "counter 9007199254740990", "counter -9007199254740991", "time -8640000000000000", "str ", "bytes ", "text "])
    assert.ok(limits.has(v), v)
  // Automerge for JavaScript reads this one back as a BigInt.
  assert.ok(!limits.has("int 9007199254740991"))
  const wide = values("wide")
  for (const v of ["int 9223372036854775807", "int -9223372036854775808", "uint 18446744073709551615", "counter 9223372036854775807", "f64 8000000000000000", "f64 7ff8000000000000"])
    assert.ok(wide.has(v), v)
})

test("long schedules have long texts and lists, and compare old versions", () => {
  const sizes = Array.from({ length: 10 }, (_, seed) => {
    const { steps } = validateScenario(generate(seed, { profile: "long" }))
    assert.ok(steps.some((s) => s.op === "diff"))
    const states = steps.flatMap((s) => s.expect?.state ?? [])
    return [Math.max(...states.map((s) => s.line.text.length)), Math.max(...states.map((s) => s.items.list.length))]
  })
  assert.ok(sizes.every(([text, list]) => text > 500 && list > 100), JSON.stringify(sizes))
  assert.ok(new Set(sizes.map(String)).size > 5)
})

test("a line ends only at a newline, wherever the data is split", () => {
  const stream = new EventEmitter()
  const lines = []
  eachLine(stream, (line) => lines.push(line))
  const data = Buffer.from('"a\u2028b\u2029🍉"\n"c"\n"rest')
  for (const byte of data) stream.emit("data", Buffer.from([byte]))
  assert.deepEqual(lines, ['"a\u2028b\u2029🍉"', '"c"'])
})

test("the cursor model orders concurrent text and resolves deleted anchors", () => {
  const base = new Sequence()
  for (const [i, c] of ["a", "d"].entries()) base.insert(i, c, i + 2, "aa")
  const [left, right] = [base.clone(), base.clone()]
  left.insert(1, "b", 4, "aa")
  right.insert(1, "c", 4, "bb")
  right.delete(0)
  left.merge(right)
  right.merge(left)
  // Of two insertions with equal counters, the higher actor comes first.
  for (const s of [left, right]) assert.equal(s.text(), "cbd")
  assert.equal(base.text(), "ad")
  assert.deepEqual(left.visible().map((e) => e.id), ["4@bb", "4@aa", "3@aa"])
  assert.equal(left.position("2@aa"), 0)
  assert.equal(left.position("3@aa"), 2)
  left.delete(2)
  assert.equal(left.position("3@aa"), 2)
})

test("cursor profiles predict current, past and deleted positions", () => {
  for (const profile of CURSOR_PROFILES) {
    const seen = new Set()
    for (let seed = 0; seed < 20; seed++) {
      const s = validateScenario(generate(seed, { profile }))
      assert.equal(s.requires.includes("elements@1"), profile === "elements")
      for (const step of s.steps) {
        if (step.op === "cursor" || step.op === "position") seen.add(step.op + (step.at ? " past" : " now"))
        if (step.op === "position" && step.expect === null) seen.add("missing element")
        if (step.basis === "reference") seen.add("reference")
      }
    }
    const want = ["cursor now", "cursor past", "position now", "position past", "reference"]
    if (profile === "elements") want.push("missing element")
    assert.deepEqual([...seen].sort(), want.sort(), profile)
  }
})

test("the blocks profile predicts text around split and joined blocks", () => {
  const used = new Set()
  for (let seed = 0; seed < 20; seed++) {
    const s = validateScenario(generate(seed, { profile: "blocks" }))
    assert.ok(s.requires.includes("spans@1") && !s.requires.includes("marks@1"))
    for (const step of s.steps) {
      for (const [action] of step.do ?? []) used.add(action)
      if (step.op !== "check") continue
      // An empty text has no spans, and the check says so.
      const spans = step.expect.spans["/line"] ?? []
      if (!spans.length) used.add("checked empty text")
      assert.equal(spans.map((x) => x.text ?? "\ufffc").join(""), step.expect.state.line.text)
      if (spans.some((x) => x.block)) used.add("checked block")
    }
  }
  assert.deepEqual([...used].sort(), ["checked block", "checked empty text", "joinBlock", "put", "splice", "splitBlock"])
})

test("the transfer profile resolves cursors that the other implementation made", () => {
  const seen = new Set()
  for (let seed = 0; seed < 20; seed++) {
    const s = validateScenario(generate(seed, { profile: "transfer" }))
    assert.equal(s.category, "interop")
    assert.ok(s.requires.includes("cursor-exchange@1") && !s.requires.includes("spans@1"))
    const sides = new Map(),
      madeBy = new Map()
    for (const { op, doc, from, side, actor, as, cursor, at, since, count } of s.steps) {
      if (actor) sides.set(doc, side ?? sides.get(from) ?? "writer")
      if (op === "cursor") madeBy.set(as, sides.get(doc))
      if (op === "changes") {
        // Applying ignores duplicates, so only the count shows that no more than the new changes were sent.
        assert.equal(typeof count, "number")
        seen.add(since ? "new changes" : "all changes")
      }
      if (op === "position" && madeBy.get(cursor) !== sides.get(doc)) seen.add(sides.get(doc) + (at ? " past" : " now"))
    }
  }
  assert.deepEqual([...seen].sort(), ["all changes", "new changes", "reader now", "reader past", "writer now", "writer past"])
})

test("the sync profile drops messages, reuses states and predicts the outcome", () => {
  const seen = new Set()
  let lost = 0
  for (let seed = 0; seed < 30; seed++) {
    const s = validateScenario(generate(seed, { profile: "sync" }))
    assert.equal(s.category, "interop")
    assert.deepEqual(s.requires, ["binary@1", "core@1", "sync@1"].filter((c) => s.requires.includes(c)))
    const received = new Set(s.steps.filter((x) => x.op === "receive").map((x) => x.data))
    for (const [i, { op, as, state, doc }] of s.steps.entries()) {
      // A message sent right after an edit carries it, unless the sides have yet to exchange summaries.
      const news = s.steps[i - 1]?.op === "edit" && s.steps[i - 1].doc === doc
      if (op === "send" && !received.has(as) && news) lost++
      if (op === "send") seen.add(received.has(as) ? "delivered" : "lost")
      if (op === "connect") seen.add(state ? "saved state" : "fresh state")
      if (op === "load") seen.add("older copy")
    }
    // At the end, every replica must have every edit.
    const edits = s.steps.filter((x) => x.op === "edit").length
    const last = s.steps.findLast((x) => x.op === "check" && x.same)
    assert.equal(last.expect.changeCount, edits)
  }
  assert.ok(lost >= 30, "only " + lost + " messages lost right after an edit")
  assert.deepEqual([...seen].sort(), ["delivered", "fresh state", "lost", "older copy", "saved state"])
})

test("the conflict model counts increments and replaces plain values", () => {
  const base = new Candidates()
  base.set("k", { counter: "1" }, 1, "aa")
  const [left, right] = [base.clone(), base.clone()]
  left.set("k", { str: "x" }, 2, "aa")
  right.increment("k", 5, 2, "bb")
  assert.deepEqual(right.at("k").map(valueOf), [{ counter: "6" }])
  // The increment applies only to the counter that was replaced.
  right.merge(left)
  assert.deepEqual(right.at("k").map(valueOf), [{ str: "x" }])

  const other = base.clone()
  other.set("k", { counter: "3" }, 2, "cc")
  right.merge(other)
  assert.deepEqual(right.at("k").map((op) => op.id), ["2@aa", "2@cc"])
  right.increment("k", -1, 3, "bb")
  assert.deepEqual(right.at("k").map(valueOf), [{ counter: "2" }])
  // A value set at the same time as a deletion stays.
  other.remove("k")
  right.set("k", { bool: true }, 4, "bb")
  right.merge(other)
  assert.deepEqual(right.at("k").map(valueOf), [{ bool: true }])
  // Nothing changed the original.
  assert.deepEqual(base.at("k").map(valueOf), [{ counter: "1" }])
})

test("values keeps concurrent winners and distinct candidates separate through competing resolutions", () => {
  const winners = new Set()
  const firstTenPatterns = new Set()
  const statusSizes = new Set()
  const scalarTypes = new Set()
  const equalWriters = new Set()
  for (let seed = 42; seed < 142; seed++) {
    const s = validateScenario(generate(seed, { profile: "values" }))
    assert.deepEqual(s.requires, ["binary@1", "changes@1", "conflict-values@1", "core@1"])
    assert.equal(s.category, "interop")
    const checks = Object.fromEntries(s.steps.filter((step) => step.op === "check").map((step) => [step.as, step]))
    const writers = s.steps.filter((step) => step.op === "fork").length + 1
    const merged = checks.merged.expect.conflictValues
    assert.equal(checks.merged.expect.headCount, writers)
    assert.equal(checks.merged.expect.changeCount, writers + 1)
    assert.equal(merged["/title"].length, writers)
    // Classify the actual writes, independently of the model's conflict sets.
    const branches = s.steps.filter((step) => step.op === "edit").slice(1, writers + 1)
    for (const step of branches) {
      for (const [, [key], value] of step.do) scalarTypes.add(key + ":" + Object.keys(value)[0])
    }
    const statuses = branches.map((step) => step.do.find(([, [key]]) => key === "status")[2])
    const distinct = new Set(statuses.map((value) => JSON.stringify(value)))
    statusSizes.add(`${writers}:${distinct.size}`)
    if (seed < 52) firstTenPatterns.add(distinct.size === 1 ? "equal" : distinct.size === writers ? "distinct" : "mixed")
    const status = checks.mergedWinner.expect.state.status
    if (distinct.size === 1) {
      equalWriters.add(writers)
      assert.ok(!Object.hasOwn(merged, "/status"))
      assert.deepEqual(status, statuses[0])
    } else {
      assert.equal(merged["/status"].length, distinct.size)
      assert.deepEqual(new Set(merged["/status"].map((value) => JSON.stringify(value))), distinct)
    }
    assert.equal(checks.loaded.same, "merged")
    const titles = []
    for (const doc of ["a", "b"]) {
      const partial = checks["partial-" + doc]
      assert.deepEqual(partial.expect.conflictValues, distinct.size === 1 ? {} : { "/status": merged["/status"] })
      assert.equal(partial.expect.headCount, 1)
      assert.equal(partial.expect.changeCount, writers + 2)
      const state = checks[partial.as + "Winner"].expect.state
      assert.deepEqual(state.status, status)
      titles.push(state.title)
    }
    const crossed = checks.crossed.expect.conflictValues
    assert.deepEqual(new Set(crossed["/title"]), new Set(titles))
    assert.deepEqual(crossed["/status"], merged["/status"])
    assert.equal(checks.crossed.expect.headCount, 2)
    assert.equal(checks.crossed.expect.changeCount, writers + 3)
    assert.deepEqual(checks.crossedWinner.expect.state.status, status)
    assert.equal(checks.crossedWinner.basis, "reference")
    assert.equal(checks.crossed.basis ?? s.basis, "invariant")
    const winner = checks.crossedWinner.expect.state.title
    const reader = s.steps.find((step) => step.side === "reader")
    const side = reader.actor > s.steps[0].actor ? 1 : 0
    assert.deepEqual(winner, titles[side])
    winners.add(side)
    assert.equal(checks.converged.same, "crossed")
    assert.deepEqual(checks.resolved.expect.conflictValues, {})
    assert.ok(!Object.hasOwn(checks.resolved.expect.state, "status"))
    assert.equal(checks.resolved.expect.headCount, 1)
    assert.equal(checks.resolved.expect.changeCount, writers + 4)
    assert.equal(checks.returned.same, "resolved")
    assert.deepEqual(checks.rewritten.expect.conflictValues, {})
    assert.equal(checks.rewritten.expect.headCount, 1)
    assert.equal(checks.rewritten.expect.changeCount, writers + 5)
    assert.ok(checks.rewritten.expect.state.status)
  }
  // Seeds 42–141 cover every possible number of distinct status values per writer count.
  assert.deepEqual(statusSizes, new Set(["2:1", "2:2", "3:1", "3:2", "3:3", "4:1", "4:2", "4:3", "4:4"]))
  assert.deepEqual(scalarTypes, new Set(["title:str", "title:int", "title:bytes", "status:str", "status:int", "status:bytes"]))
  assert.deepEqual(firstTenPatterns, new Set(["equal", "mixed", "distinct"]))
  assert.deepEqual(equalWriters, new Set([2, 3, 4]))
  assert.equal(winners.size, 2)
})

test("the conflicts profile builds on conflicts in maps and lists", () => {
  const seen = new Set()
  let wide = 0
  for (let seed = 0; seed < 30; seed++) {
    const s = validateScenario(generate(seed, { profile: "conflicts" }))
    assert.ok(s.requires.includes("conflicts@1") && s.requires.includes("counter@1"))
    let conflicts = {}
    for (const { op, do: mutations = [], expect, at } of s.steps) {
      if (at) seen.add("past")
      if (expect) {
        conflicts = expect.conflicts
        for (const [pointer, found] of Object.entries(conflicts)) {
          seen.add(pointer.startsWith("/l/") ? "list conflict" : "map conflict")
          const tags = new Set(Object.values(found).map((v) => Object.keys(v)[0]))
          if (tags.has("counter") && tags.size > 1 && Object.keys(found).length > 2) wide++
        }
      }
      // An edit right after a check meets the conflicts that the check saw.
      if (op !== "edit") continue
      for (const [action, path] of mutations) if (conflicts["/" + path.join("/")]) seen.add(action + " on conflict")
      conflicts = {}
    }
  }
  assert.ok(wide >= 30, "only " + wide + " conflicts between several counters and plain values")
  assert.deepEqual(
    [...seen].sort(),
    ["del on conflict", "inc on conflict", "insert on conflict", "list conflict", "map conflict", "past", "put on conflict"],
  )
})

test("sync steps follow the order that the protocol assumes", () => {
  const base = () => ({
    ...example(),
    steps: [
      { op: "create", doc: "a", actor: "aa" },
      { op: "create", doc: "b", actor: "bb" },
      { op: "connect", doc: "a", peer: "b" },
      { op: "connect", doc: "b", peer: "a" },
      { op: "send", doc: "a", peer: "b", as: "m1", quiet: false },
      { op: "send", doc: "a", peer: "b", as: "m2" },
      { op: "check", doc: "a", as: "empty", expect: { state: {} } },
    ],
  })
  const receive = (data) => ({ op: "receive", doc: "b", peer: "a", data })
  const connect = (doc, peer, state) => ({ op: "connect", doc, peer, ...(state && { state }) })
  const save = { op: "saveSync", doc: "a", peer: "b", as: "s" }
  const sync = { op: "sync", doc: "a", peer: "b" }
  const steps = (...more) => {
    const s = base()
    s.steps.push(...more)
    return validateScenario(s)
  }
  assert.deepEqual(steps(receive("m1"), receive("m2"), sync).requires, ["core@1", "sync@1"])
  // Reconnecting loses what was on its way.
  steps(save, connect("a", "b", "s"), connect("b", "a"), sync)
  for (const [more, error] of [
    [[receive("m2")], /must receive m1/],
    [[receive("m1"), receive("m1")], /must receive m2/],
    [[receive("m1"), sync], /undelivered: m2/],
    [[connect("a", "b"), sync], /not connected/],
    [[connect("a", "b"), connect("b", "a"), receive("m1")], /must receive nothing/],
    [[connect("a", "b", "m1")], /missing saveSync/],
    [[connect("a", "a")], /invalid peer/],
    [[connect("a", "z")], /invalid peer/],
    [[{ op: "create", doc: "c", actor: "cc" }, { ...save, peer: "c" }], /never connected/],
    // A send that must be quiet leaves nothing to receive.
    [[receive("m1"), receive("m2"), { op: "send", doc: "a", peer: "b", as: "m3", quiet: true }, receive("m3")], /must receive nothing/],
  ])
    assert.throws(() => steps(...more), error)
})

test("a sync state stays with the side that made it", () => {
  const s = read(root + "scenarios/interop/sync-exchange.json")
  validateScenario(s)
  s.steps.find((x) => x.op === "connect" && x.state === "a_state").state = "b_state"
  assert.throws(() => validateScenario(s), /b_state belongs to the other side/)
})

test("a received message may not replace what its sender did", () => {
  const steps = [
    { op: "create", doc: "a", actor: "aa" },
    { op: "edit", doc: "a", do: [["put", ["x"], { list: [] }]] },
    { op: "fork", doc: "b", from: "a", actor: "bb" },
    { op: "edit", doc: "a", do: [["put", ["x"], { text: "t" }]] },
    { op: "connect", doc: "a", peer: "b" },
    { op: "connect", doc: "b", peer: "a" },
    { op: "send", doc: "a", peer: "b", as: "m" },
    { op: "receive", doc: "b", peer: "a", data: "m" },
    { op: "cursor", doc: "b", path: ["x"], index: "end", as: "c" },
    { op: "check", doc: "b", as: "done", expect: { changeCount: 1 } },
  ]
  assert.ok(validateScenario({ ...example(), steps }).requires.includes("list-cursors@1"))
})

test("a peer that never settles, stays silent or answers wrongly fails", async () => {
  // A stand-in whose only behavior is its reply to send.
  const run = async (reply, last) => {
    const script = `
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {op}=JSON.parse(line)
        const ok=op==="hello"?{version:"1",protocol:2,capabilities:["core@1","sync@1"]}:
          op==="inspect"?${JSON.stringify(obs)}:op==="send"?${JSON.stringify(reply)}:null
        console.log(JSON.stringify({ok}))
      })`
    const adapter = new Adapter({ command: [process.execPath, "-e", script], version: "1" })
    const s = example()
    s.steps = [
      { op: "create", doc: "a", actor: "aa" },
      { op: "create", doc: "b", actor: "bb" },
      { op: "connect", doc: "a", peer: "b" },
      { op: "connect", doc: "b", peer: "a" },
      last,
      { op: "check", doc: "a", as: "done", expect: { state: obs.state } },
    ]
    delete s.requires
    try {
      return await evaluate(validateScenario(s), ["x"], new Map([["x", adapter]]))
    } finally {
      adapter.stop()
    }
  }
  const sync = { op: "sync", doc: "a", peer: "b" }
  const send = { op: "send", doc: "a", peer: "b", as: "m", quiet: false }
  assert.equal((await run(null, sync)).status, "passed")
  assert.equal((await run("42", send)).status, "passed")
  const endless = await run("42", sync)
  assert.deepEqual([endless.status, endless.path], ["failed", "a-b/sync"])
  const silent = await run(null, send)
  assert.deepEqual([silent.status, silent.path], ["failed", "m/quiet"])
  assert.equal((await run(7, send)).status, "infrastructure-error")
})

test("rich text profiles cover every edit and check each whole-text update", () => {
  const used = { marks: new Set(), spans: new Set() }
  for (const profile of ["marks", "spans"]) {
    for (let seed = 0; seed < 50; seed++) {
      const s = validateScenario(generate(seed, { profile, disjoint: seed % 2 === 0 }))
      assert.ok(s.requires.includes("marks@1"))
      assert.equal(s.requires.includes("spans@1"), profile === "spans")
      s.steps.forEach((step, i) => {
        for (const mutation of step.do ?? []) {
          used[profile].add(mutation[0])
          if (mutation[0] !== "updateSpans") continue
          assert.deepEqual(s.steps[i + 1].expect, { spans: { "/line": mutation[2] } })
        }
      })
    }
  }
  const blocks = ["splitBlock", "joinBlock", "updateSpans"]
  for (const op of ["mark", "unmark", "splice"]) assert.ok(used.marks.has(op) && used.spans.has(op), op)
  for (const op of blocks) assert.ok(used.spans.has(op) && !used.marks.has(op), op)
})

test("a known oracle failure does not count against a correct candidate, and shrink drops spans", async () => {
  // Stand-ins that keep only the last updateSpans. The oracle always gets the text wrong.
  // The candidate gets it wrong only if a "bad" span is written.
  const fake = (name, observe) => {
    let spans
    return {
      name,
      version: "1",
      hello: async () => ({ capabilities: ["core@1", "text@1", "spans@1"] }),
      send: async ({ op, do: edits }) => {
        if (op === "reset") spans = []
        for (const m of edits ?? []) if (m[0] === "updateSpans") spans = m[2]
        if (op !== "inspect") return null
        return { state: {}, heads: [], graph: {}, actors: {}, conflicts: {}, spans: { "/t": observe(spans) } }
      },
    }
  }
  const text = (spans) => spans.map((s) => s.text).join("")
  const scenario = (spans, expected) => ({
    format: 1,
    id: "known-oracle-failure",
    category: "rich-text",
    description: "test",
    basis: "invariant",
    source: "test",
    requires: ["core@1", "text@1", "spans@1"],
    steps: [
      { op: "create", doc: "a", actor: "aa" },
      { op: "edit", doc: "a", do: [["updateSpans", ["t"], spans, { default: "none" }]] },
      { op: "check", doc: "a", as: "end", expect: { spans: { "/t": [{ text: expected }] } } },
    ],
  })
  const right = fake("right", (spans) => [{ text: text(spans) }])
  const wrong = fake("wrong", () => [{ text: "wrong" }])
  const known = scenario([{ text: "ab" }], "ab")
  known.xfail = { wrong: { path: "end/spans/~1t/0/text", actual: "wrong", reason: "known" } }
  const pool = new Map([["right", right], ["wrong", wrong]])
  assert.equal((await evaluate(known, ["wrong"], pool)).status, "expected-failure")
  assert.equal((await evaluateWithOracle(known, ["right"], pool, { oracle: "wrong" })).status, "passed")
  delete known.xfail
  assert.equal(
    (await evaluateWithOracle(known, ["right"], pool, { oracle: "wrong" })).status,
    "infrastructure-error",
  )

  const picky = fake("picky", (spans) => [{ text: text(spans).includes("bad") ? "bad" : "good" }])
  const failing = scenario(
    [{ text: "one" }, { block: { type: { str: "p" } } }, { text: "bad" }, { block: {} }, { text: "two" }],
    "good",
  )
  const shrunk = await shrinkScenario(failing, ["picky"], new Map([["picky", picky]]))
  assert.deepEqual(shrunk.scenario.steps[1].do[0][2], [{ text: "bad" }])
})

test("shrink reduces a crash or timeout and never takes a different one for it", async () => {
  // Writing "bad" panics with a length that depends on the schedule. Writing it before "guard" is
  // another crash, which a careless reduction would find. "slow" never answers.
  const script = `
    let guarded=false, edits=0
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const {op,do:list=[]}=JSON.parse(line)
      if(op==="reset"){ guarded=false; edits=0 }
      for(const [,[key],value] of list){
        edits++
        if(key==="guard") guarded=true
        if(key==="slow") return
        if(key==="caught") process.stderr.write("thread 'main' (1) panicked at src/old.rs:1:1:\\nan earlier panic\\n")
        if(key==="silent") return process.exit(3)
        if(value.str?.includes("💡")){
          const panic=guarded?"src/a.rs:10:5:\\nthe len is "+edits+" but the index is 7":"src/b.rs:20:5:\\nthe len is 0 but the index is 7"
          process.stderr.write("\\nthread 'main' (1) panicked at "+panic+"\\nnote: more\\n")
          process.exitCode=101
          return process.stdin.destroy()
        }
      }
      console.log(JSON.stringify({ok:op==="hello"?{version:"1",protocol:2,capabilities:["core@1","list@1","queue@1"]}:op==="inspect"?${JSON.stringify(obs)}:null}))
    })`
  const adapter = new Adapter({ version: "1", command: [process.execPath, "--input-type=commonjs", "-e", script] })
  // Only the request that never gets an answer has a short limit, so a busy machine changes nothing.
  const send = adapter.send
  adapter.send = function (request) {
    this.timeout = request.do?.some(([, [key]]) => key === "slow") ? 0.05 : 15
    return send.call(this, request)
  }
  const pool = new Map([["bad", adapter]])
  const put = (doc, key, str) => ({ op: "edit", doc, do: [["put", [key], { str }]] })
  const scenario = (...steps) => ({
    ...example(),
    steps: [
      { op: "create", doc: "a", actor: "aa" },
      { op: "fork", doc: "b", from: "a", actor: "bb" },
      put("b", "noise", "x"),
      { op: "merge", doc: "a", from: "b" },
      ...steps,
      { op: "check", doc: "a", as: "end", expect: { headCount: 1 } },
    ],
  })
  try {
    const crash = scenario(put("a", "guard", "yes"), put("a", "noise", "x"), put("a", "k", "far from it 💡!"))
    const { error, crash: signature } = await evaluate(crash, ["bad"], pool)
    assert.equal(error, "adapter exited 101: the len is 4 but the index is 7 at src/a.rs:10:5")
    const { scenario: small } = await shrinkScenario(crash, ["bad"], pool)
    // Both the guard and the text at the end of the string are needed for this crash.
    assert.deepEqual(small.steps.slice(0, 3), [crash.steps[0], put("a", "guard", "s"), put("a", "k", "💡")])
    assert.equal(small.steps.length, 4)
    assert.equal((await evaluate(validateScenario(small), ["bad"], pool)).crash, signature)

    // The result needs what its own steps need, and what the original said that no step shows.
    const listed = scenario({ op: "edit", doc: "a", do: [["put", ["l"], { list: [] }]] }, put("a", "k", "💡"))
    assert.equal((await shrinkScenario(listed, ["bad"], pool)).scenario.requires, undefined)
    const queued = { ...listed, requires: ["queue@1"] }
    assert.deepEqual((await shrinkScenario(queued, ["bad"], pool)).scenario.requires, ["queue@1"])

    // A panic that the adapter survived does not explain a later crash.
    const silent = await evaluate(scenario(put("a", "caught", "x"), put("a", "silent", "x")), ["bad"], pool)
    assert.equal(silent.crash, "exit 3 during edit")
    assert.equal(describeCrash(1, "edit", "TypeError: no 5\n").signature, "exit 1: TypeError: no #")
    assert.match(describeCrash(101, "edit", "panicked at /a b/c.rs:1:2:\noops\n").signature, /oops at \/a b\/c\.rs:1:2$/)

    const slow = await shrinkScenario(scenario(put("a", "noise", "x"), put("a", "slow", "x")), ["bad"], pool)
    assert.deepEqual(slow.scenario.steps.map((s) => s.op), ["create", "edit", "check"])
    assert.equal((await evaluate(validateScenario(slow.scenario), ["bad"], pool)).crash, "edit timed out")
  } finally {
    adapter.stop()
  }
})

test("CLI shrink minimizes a failing scenario while preserving the failure signature", () => {
  const dir = mkdtempSync(tmpdir() + "/automerge-shrink-")
  const manifest = dir + "/manifest.json"
  const scenario = dir + "/big.json"
  const out = dir + "/small.json"
  // Mock adapter fails only when key "trigger" has been written (ignoring other edits).
  const script = `
    const rl=require("node:readline").createInterface({input:process.stdin})
    let seen=false
    rl.on("line",l=>{
      const r=JSON.parse(l)
      if(r.op==="hello") return console.log(JSON.stringify({ok:{version:"1",protocol:2,capabilities:["core@1"]}}))
      if(r.op==="reset"){ seen=false; return console.log(JSON.stringify({ok:null})) }
      if(r.op==="edit"){ for(const [,p] of r.do) if(p[0]==="trigger") seen=true; return console.log(JSON.stringify({ok:null})) }
      if(r.op==="inspect") return console.log(JSON.stringify({ok:{state:{x:{int:seen?"999":"1"}},objects:{},conflicts:{},heads:["${"a".repeat(64)}"],graph:{"${"a".repeat(64)}":[]},actors:{"${"a".repeat(64)}":"aa"}}}))
      console.log(JSON.stringify({ok:null}))
    })`
  writeFileSync(
    manifest,
    JSON.stringify({
      protocol: 2,
      adapters: {
        buggy: { command: [process.execPath, "--input-type=commonjs", "-e", script], version: "1" },
      },
    }),
  )
  writeFileSync(
    scenario,
    JSON.stringify({
      format: 1,
      id: "shrink-me",
      category: "core",
      description: "Scenario with noise edits before and after the trigger",
      source: "test",
      basis: "invariant",
      requires: ["core@1"],
      steps: [
        { op: "create", doc: "a", actor: "aa" },
        { op: "edit", doc: "a", do: [["put", ["noise1"], { str: "abcdef" }]] },
        { op: "edit", doc: "a", do: [["put", ["noise2"], { int: "2" }], ["put", ["trigger"], { str: "hello world" }]] },
        { op: "edit", doc: "a", do: [["put", ["noise3"], { bool: true }]] },
        { op: "check", doc: "a", as: "end", expect: { state: { x: { int: "1" } } } },
      ],
    }),
  )
  const run = spawnSync(
    process.execPath,
    [root + "automerge-eval", "shrink", scenario, "--manifest", manifest, "--adapter", "buggy", "--out", out],
    { encoding: "utf8" },
  )
  assert.equal(run.status, 0, run.stderr)
  const info = JSON.parse(run.stdout)
  assert.equal(info.originalSteps, 5)
  assert.equal(info.shrunkSteps, 3)
  const shrunk = validateScenario(read(out))
  assert.equal(shrunk.steps.length, 3)
  assert.equal(shrunk.steps[1].do.length, 1)
  assert.equal(shrunk.steps[1].do[0][1][0], "trigger")
  assert.equal(shrunk.steps[1].do[0][2].str.length, 1)
})

test("upstream static binary validation rejects path traversal and SHA-256 mismatch", () => {
  const base = read(root + "scenarios/persistence/upstream-overlong-leb.json")
  validateScenario(base)
  const badHash = structuredClone(base)
  badHash.steps[0].sha256 = "0".repeat(64)
  assert.throws(() => validateScenario(badHash), /digest mismatch/)
  const badPath = structuredClone(base)
  badPath.steps[0].file = "../portable-values.json"
  assert.throws(() => validateScenario(badPath))
})

test("conflict-values@1 compares canonical value sets and derives them from conflicts@1", async () => {
  const s = validateScenario(read(root + "scenarios/conflicts/conflict-values-lifecycle.json"))
  assert.ok(s.requires.includes("conflict-values@1"))
  assert.ok(!s.requires.includes("conflicts@1"))
  // Dropping a value fails conflictValues comparison
  const dropped = {
    ...obs,
    state: { x: { int: "789" } },
    heads: ["a".repeat(64), "b".repeat(64)],
    graph: { ["a".repeat(64)]: [], ["b".repeat(64)]: [] },
    actors: { ["a".repeat(64)]: "aa", ["b".repeat(64)]: "bb" },
    conflictValues: {},
  }
  const small = {
    format: 1,
    id: "cv-check",
    category: "conflicts",
    description: "test",
    source: "test",
    basis: "invariant",
    requires: ["core@1", "conflict-values@1"],
    steps: [
      { op: "create", doc: "a", actor: "aa" },
      { op: "check", doc: "a", as: "end", expect: { conflictValues: { "/x": [{ int: "456" }, { int: "789" }] } } },
    ],
  }
  const fail = await probe(small, dropped, ["core@1", "conflict-values@1"])
  assert.equal(fail.status, "failed")
  assert.match(fail.path, /conflictValues/)
  // Observation with op-ID conflicts satisfies conflictValues automatically
  const viaConflicts = {
    ...dropped,
    conflictValues: undefined,
    conflicts: { "/x": { "1@aa": { int: "456" }, "1@bb": { int: "789" } } },
  }
  delete viaConflicts.conflictValues
  const pass = await probe(small, viaConflicts, ["core@1", "conflicts@1", "conflict-values@1"])
  assert.equal(pass.status, "passed")
})

test("marks and spans compare by meaning, not by how an adapter divides them", () => {
  const yes = { bool: true }
  const mark = (name, start, end, value = yes) => ({ name, start, end, value })
  assert.deepEqual(
    canonicalMarks([mark("em", 4, 6), mark("bold", 2, 4), mark("bold", 0, 2), mark("link", 0, 3, { null: null })]),
    [mark("bold", 0, 4), mark("em", 4, 6)],
  )
  // Different values, gaps and other marks in between all stay distinct
  const apart = [mark("c", 0, 2, { str: "red" }), mark("c", 2, 4, { str: "blue" }), mark("c", 5, 6, { str: "blue" })]
  assert.deepEqual(canonicalMarks(apart), apart)
  const block = { block: { type: { str: "p" }, gone: { null: null } } }
  assert.deepEqual(
    canonicalSpans([{ text: "a", marks: { em: { null: null } } }, { text: "b" }, block, { text: "c", marks: { em: yes } }]),
    [{ text: "ab" }, block, { text: "c", marks: { em: yes } }],
  )
})

test("a wrong or missing mark, span or change actor fails", async () => {
  const s = validateScenario(read(root + "scenarios/rich-text/block-split-join.json"))
  const caps = s.requires
  const steps = [s.steps[0], { op: "check", doc: "a", as: "end" }]
  const text = { ...obs, state: { t: { text: "hi" } }, objects: { "/t": "1@aa" } }
  const bold = [{ name: "bold", start: 0, end: 2, value: { bool: true } }]
  const spans = { "/t": [{ text: "hi", marks: { bold: { bool: true } } }] }
  const good = { ...text, marks: { "/t": bold }, spans }
  const run = (observation) =>
    probe({ ...s, steps: [steps[0], { ...steps[1], expect: { marks: good.marks, spans } }] }, observation, caps)
  assert.equal((await run(good)).status, "passed")
  const noMarks = await run({ ...good, marks: {} })
  assert.equal(noMarks.status, "failed")
  assert.match(noMarks.path, /marks/)
  const plain = await run({ ...good, spans: { "/t": [{ text: "hi" }] } })
  assert.equal(plain.status, "failed")
  assert.match(plain.path, /spans/)
  const { spans: _, ...unreported } = good
  assert.equal((await run(unreported)).status, "failed")
  const anonymous = await run({ ...good, actors: { ["a".repeat(64)]: "aa" } })
  assert.notEqual(anonymous.status, "passed")
})

test("rich text edits imply their capabilities and reject bad values", () => {
  const base = read(root + "scenarios/rich-text/block-split-join.json")
  const edit = (...mutation) => ({ ...base, steps: [...base.steps, { op: "edit", doc: "a", do: [mutation] }] })
  validateScenario(edit("mark", ["t"], 0, 1, "em", { bool: true }, "none"))
  const requires = (...mutation) => validateScenario({ ...base, steps: [base.steps[0], edit(...mutation).steps.at(-1), { op: "check", doc: "a", as: "end", expect: { headCount: 1 } }] }).requires
  assert.deepEqual(requires("mark", ["t"], 0, 1, "em", { bool: true }, "none"), ["core@1", "marks@1", "text@1"])
  assert.deepEqual(requires("joinBlock", ["t"], 0), ["core@1", "spans@1", "text@1"])
  for (const bad of [
    ["mark", ["t"], 0, 1, "em", { bool: true }],
    ["mark", ["t"], 0, 1, "em", { bool: true }, "sideways"],
    ["mark", ["t"], 0, 1, "em", { text: "x" }, "none"],
    ["splitBlock", ["t"], 0],
    ["updateSpans", ["t"], [{ text: "" }], { default: "none" }],
    ["updateSpans", ["t"], [{ text: "a", block: {} }], { default: "none" }],
    ["updateSpans", ["t"], [{ text: "a" }], {}],
  ])
    assert.throws(() => validateScenario(edit(...bad)), JSON.stringify(bad))
})

test("cursor and element steps imply their capabilities and check positions", async () => {
  const at = (op, fields) => ({ op, doc: "a", path: ["t"], ...fields })
  const scenario = (steps, requires, category = "cursors") => ({
    format: 1,
    id: "positions",
    category,
    description: "test",
    basis: "invariant",
    source: "test",
    requires: ["core@1", "text@1", ...requires],
    steps: [
      { op: "create", doc: "a", actor: "aa" },
      { op: "edit", doc: "a", do: [["put", ["t"], { text: "ab" }]] },
      ...steps,
    ],
  })
  const cursor = at("cursor", { index: 1, as: "c" })
  const found = at("position", { cursor: "c", as: "p", expect: 1 })
  const ids = at("elements", { as: "ids" })
  const gone = at("position", { element: ["ids", 0], as: "gone", expect: null })
  for (const [steps, ...needed] of [
    [[cursor, found], "cursors@1"],
    [[ids, gone], "elements@1"],
    [[{ ...cursor, move: "before" }, found], "cursor-before@1", "cursors@1"],
    [[{ op: "edit", doc: "a", do: [["put", ["l"], { list: [] }]] }, { ...cursor, path: ["l"] }, found], "cursors@1", "list-cursors@1", "list@1"],
  ])
    assert.deepEqual(validateScenario(scenario(steps, [])).requires, ["core@1", "text@1", ...needed].sort())
  // Only a cursor on a list needs list-cursors@1, so follow the list through its document's history.
  const edit = (doc, ...mutations) => ({ op: "edit", doc, do: mutations })
  const list = ["put", ["x"], { list: [] }]
  const text = ["put", ["x"], { text: "ab" }]
  const fork = { op: "fork", doc: "b", from: "a", actor: "bb" }
  const load = { op: "load", doc: "b", actor: "bb", data: "saved" }
  const on = (doc, fields = {}) => ({ ...cursor, doc, path: ["x"], ...fields })
  for (const [expected, ...steps] of [
    [true, edit("a", list), on("a")],
    [false, edit("a", list, text), on("a")],
    [false, edit("a", list, ["del", ["x"]], text), on("a")],
    // Another document's list at the same path says nothing about this one.
    [false, fork, edit("a", list), edit("b", text), on("b")],
    [true, fork, edit("b", list), { op: "merge", doc: "a", from: "b" }, on("a")],
    // The merged document has already replaced the list.
    [false, edit("a", list), fork, edit("a", text), { op: "merge", doc: "a", from: "b" }, on("a")],
    // Either of two concurrent values can win.
    [true, fork, edit("a", text), edit("b", list), { op: "merge", doc: "a", from: "b" }, on("a")],
    [true, edit("a", list), { op: "save", doc: "a", as: "saved" }, edit("a", text), load, on("b")],
    [false, edit("a", text), { op: "save", doc: "a", as: "saved" }, edit("a", list), load, on("b")],
    [true, fork, edit("b", list), { op: "changes", doc: "b", as: "delta" }, { op: "apply", doc: "a", data: "delta" }, on("a")],
    [true, edit("a", list), { op: "check", doc: "a", as: "then" }, edit("a", text), on("a", { at: "then" })],
    [false, edit("a", text), { op: "check", doc: "a", as: "then" }, edit("a", list), on("a", { at: "then" })],
    // Replacing a map replaces the list inside it. An item of a list has no fixed index.
    [false, edit("a", ["put", ["m"], { map: {} }], ["put", ["m", "x"], { list: [] }], ["put", ["m"], { map: {} }], ["put", ["m", "x"], { text: "ab" }]), on("a", { path: ["m", "x"] })],
    [true, edit("a", list, ["insert", ["x", 0], { list: [] }], ["insert", ["x", 0], { int: "1" }]), on("a", { path: ["x", 1] })],
  ]) {
    // Resolve the cursor in the document and version where it was made.
    const { op, index, as, ...where } = steps.at(-1)
    const { requires } = validateScenario(scenario([...steps, { ...found, ...where }], []))
    assert.equal(requires.includes("list-cursors@1"), expected, JSON.stringify(steps))
  }
  const crossed = [cursor, { op: "create", doc: "b", actor: "bb", side: "reader" }, { ...found, doc: "b" }]
  assert.ok(validateScenario(scenario(crossed, [], "interop")).requires.includes("cursor-exchange@1"))
  for (const bad of [
    [cursor],
    [found],
    [cursor, { ...found, expect: null }],
    [cursor, { ...found, expect: undefined }],
    [{ ...cursor, index: "middle" }, found],
    [cursor, { ...found, cursor: undefined, element: ["c", 0] }],
  ])
    assert.throws(() => validateScenario(JSON.parse(JSON.stringify(scenario(bad, ["cursors@1", "elements@1"])))))

  // A stand-in that always answers with these positions.
  const run = (steps, requires, answer) => {
    const fake = {
      version: "1",
      hello: async () => ({ capabilities: ["core@1", "text@1", ...requires] }),
      send: async ({ op, ...r }) => ({ cursor: "3@aa", elements: ["2@aa"], position: answer(r) })[op] ?? null,
    }
    return evaluate(scenario(steps, requires), ["fake"], new Map([["fake", fake]]))
  }
  assert.equal((await run([cursor, found], ["cursors@1"], (r) => (r.cursor === "3@aa" ? 1 : 0))).status, "passed")
  const off = await run([cursor, found], ["cursors@1"], () => 0)
  assert.deepEqual([off.status, off.path, off.expected, off.actual], ["failed", "p", 1, 0])
  assert.equal((await run([ids, gone], ["elements@1"], (r) => (r.element === "2@aa" ? null : 0))).status, "passed")
  assert.equal((await run([ids, gone], ["elements@1"], () => 0)).path, "gone")
  const short = await run([ids, { ...gone, element: ["ids", 1] }], ["elements@1"], () => null)
  assert.equal(short.path, "ids")
})

test("adapters must answer cursor requests with the right type", async () => {
  const program = (reply) =>
    `require("node:readline").createInterface({input:process.stdin}).on("line",()=>console.log(${JSON.stringify(JSON.stringify({ ok: reply }))}))`
  const path = ["t"]
  for (const [request, reply, valid] of [
    [{ op: "cursor", index: "end" }, "e", true],
    [{ op: "cursor", index: 0 }, 0, false],
    [{ op: "position", cursor: "e" }, 0, true],
    [{ op: "position", element: "2@aa" }, null, true],
    [{ op: "position", cursor: "e" }, "0", false],
    [{ op: "elements" }, [], true],
    [{ op: "elements" }, ["2"], false],
  ]) {
    const adapter = new Adapter({ command: [process.execPath, "-e", program(reply)], version: "1" })
    try {
      const sent = adapter.send({ ...request, doc: "a", path })
      if (valid) assert.deepEqual(await sent, reply)
      else await assert.rejects(sent)
    } finally {
      adapter.stop()
    }
  }
})

test("JavaScript adapter preserves nested text vs str two maps deep inside conflicts", async () => {
  const manifest = read(root + "versions.json")
  const js = new Adapter(manifest.adapters.javascript)
  try {
    await js.hello()
    await js.send({ op: "reset" })
    await js.send({ op: "create", doc: "a", actor: "aa" })
    await js.send({ op: "fork", doc: "b", from: "a", actor: "bb" })
    await js.send({
      op: "edit",
      doc: "a",
      do: [
        ["put", ["x"], { map: {} }],
        ["put", ["x", "inner"], { map: {} }],
        ["put", ["x", "inner", "t"], { text: "hello" }],
        ["put", ["x", "inner", "s"], { str: "world" }],
      ],
    })
    await js.send({
      op: "edit",
      doc: "b",
      do: [
        ["put", ["x"], { map: {} }],
        ["put", ["x", "inner"], { map: {} }],
        ["put", ["x", "inner", "t"], { text: "bye" }],
      ],
    })
    await js.send({ op: "merge", doc: "a", from: "b" })
    const obs = await js.send({ op: "inspect", doc: "a" })
    assert.deepEqual(obs.conflicts["/x"]["1@aa"], {
      map: { inner: { map: { t: { text: "hello" }, s: { str: "world" } } } },
    })
    assert.deepEqual(obs.conflicts["/x"]["1@bb"], {
      map: { inner: { map: { t: { text: "bye" } } } },
    })
  } finally {
    js.stop()
  }
})

test("shrink with --oracle keeps oracle passing and compares conflictValues identically to replay", () => {
  const dir = mkdtempSync(tmpdir() + "/automerge-shrink-oracle-")
  const manifest = dir + "/manifest.json"
  const scenarioA = dir + "/keep-oracle.json"
  const outA = dir + "/keep-oracle.shrunk.json"
  // Oracle passes when "a" has key "v" === "hello", candidate returns "wrong" when key "v" === "hello"
  const peer = (bad) => `
    const rl=require("node:readline").createInterface({input:process.stdin})
    let val=""
    rl.on("line",l=>{
      const r=JSON.parse(l)
      if(r.op==="hello") return console.log(JSON.stringify({ok:{version:"1",protocol:2,capabilities:["core@1"]}}))
      if(r.op==="reset"){ val=""; return console.log(JSON.stringify({ok:null})) }
      if(r.op==="edit"){ for(const [,p,v] of r.do) if(p[0]==="v") val=v.str; return console.log(JSON.stringify({ok:null})) }
      if(r.op==="inspect") return console.log(JSON.stringify({ok:{state:val?{v:{str:${bad ? 'val==="hello"?"wrong":val' : "val"}}}:{},objects:{},conflicts:{},heads:["${"a".repeat(64)}"],graph:{"${"a".repeat(64)}":[]},actors:{"${"a".repeat(64)}":"aa"}}}))
      console.log(JSON.stringify({ok:null}))
    })`
  // Also test conflictValues divergence detected identically by shrink and replay.
  const cvOracle = `
    const rl=require("node:readline").createInterface({input:process.stdin})
    rl.on("line",l=>{
      const r=JSON.parse(l)
      if(r.op==="hello") return console.log(JSON.stringify({ok:{version:"1",protocol:2,capabilities:["core@1","conflicts@1","conflict-values@1"]}}))
      if(r.op==="inspect") return console.log(JSON.stringify({ok:{state:{x:{int:"2"}},objects:{},conflicts:{"/x":{"1@aa":{int:"1"},"1@bb":{int:"2"}}},heads:["${"a".repeat(64)}"],graph:{"${"a".repeat(64)}":[]},actors:{"${"a".repeat(64)}":"aa"}}}))
      console.log(JSON.stringify({ok:null}))
    })`
  const cvCand = `
    const rl=require("node:readline").createInterface({input:process.stdin})
    rl.on("line",l=>{
      const r=JSON.parse(l)
      if(r.op==="hello") return console.log(JSON.stringify({ok:{version:"1",protocol:2,capabilities:["core@1","conflict-values@1"]}}))
      if(r.op==="inspect") return console.log(JSON.stringify({ok:{state:{x:{int:"2"}},objects:{},conflicts:{},conflictValues:{},heads:["${"a".repeat(64)}"],graph:{"${"a".repeat(64)}":[]},actors:{"${"a".repeat(64)}":"aa"}}}))
      console.log(JSON.stringify({ok:null}))
    })`
  writeFileSync(
    manifest,
    JSON.stringify({
      protocol: 2,
      adapters: {
        oracle: { command: [process.execPath, "--input-type=commonjs", "-e", peer(false)], version: "1" },
        cand: { command: [process.execPath, "--input-type=commonjs", "-e", peer(true)], version: "1" },
        cvOracle: { command: [process.execPath, "--input-type=commonjs", "-e", cvOracle], version: "1" },
        cvCand: { command: [process.execPath, "--input-type=commonjs", "-e", cvCand], version: "1" },
      },
    }),
  )
  writeFileSync(
    scenarioA,
    JSON.stringify({
      format: 1,
      id: "keep-oracle",
      category: "core",
      description: "Shrinking must not shorten 'hello' and break the oracle",
      source: "test",
      basis: "invariant",
      requires: ["core@1"],
      steps: [
        { op: "create", doc: "a", actor: "aa" },
        { op: "edit", doc: "a", do: [["put", ["noise"], { str: "drop-me" }]] },
        { op: "edit", doc: "a", do: [["put", ["v"], { str: "hello" }]] },
        { op: "check", doc: "a", as: "end", expect: { state: { v: { str: "hello" } } } },
      ],
    }),
  )
  const rA = spawnSync(
    process.execPath,
    [root + "automerge-eval", "shrink", scenarioA, "--manifest", manifest, "--adapter", "cand", "--oracle", "oracle", "--out", outA],
    { encoding: "utf8" },
  )
  assert.equal(rA.status, 0, rA.stderr)
  const shrunkA = read(outA)
  assert.equal(shrunkA.steps.length, 3)
  // "hello" MUST remain intact so the oracle still passes!
  assert.equal(shrunkA.steps[1].do[0][2].str, "hello")

  const scenarioCV = dir + "/cv-diverge.json"
  const outCV = dir + "/cv-diverge.shrunk.json"
  writeFileSync(
    scenarioCV,
    JSON.stringify({
      format: 1,
      id: "cv-diverge",
      category: "conflicts",
      description: "Shrink must see conflictValues oracle divergence just like replay",
      source: "test",
      basis: "invariant",
      requires: ["core@1", "conflict-values@1"],
      steps: [
        { op: "create", doc: "a", actor: "aa" },
        { op: "edit", doc: "a", do: [["put", ["noise"], { int: "1" }]] },
        { op: "check", doc: "a", as: "end", expect: { headCount: 1 } },
      ],
    }),
  )
  const rCV = spawnSync(
    process.execPath,
    [root + "automerge-eval", "shrink", scenarioCV, "--manifest", manifest, "--adapter", "cvCand", "--oracle", "cvOracle", "--out", outCV],
    { encoding: "utf8" },
  )
  assert.equal(rCV.status, 0, rCV.stderr)
  assert.equal(read(outCV).steps.length, 2)
})

test("rich generator does not resend queued changes [1, 2] on recovery apply", () => {
  const s = validateScenario(generate(42, { profile: "rich" }))
  const applies = s.steps.filter((st) => st.op === "apply")
  assert.deepEqual(applies[0].indices, [2, 1])
  assert.ok(Array.isArray(applies[1].indices))
  assert.ok(!applies[1].indices.includes(1) && !applies[1].indices.includes(2))
})

test("core generator replaces repeated assignments so that every edit makes a change", async () => {
  const manifest = read(root + "versions.json")
  const js = new Adapter(manifest.adapters.javascript)
  const pool = new Map([["javascript", js]])
  try {
    // "#" marks a value that the generator substituted for a repeat of the current one.
    const repeats = [true, false].flatMap((disjoint) =>
      Array.from({ length: 200 }, (_, seed) => generate(seed, { profile: "core", disjoint }))
        .filter((s) => JSON.stringify(s.steps).includes("#"))
        .slice(0, 5),
    )
    assert.equal(repeats.length, 10)
    for (const s of repeats) {
      validateScenario(s)
      const r = await evaluate(s, ["javascript"], pool)
      assert.equal(r.status, "passed", JSON.stringify(r))
      const editsBeforeJoin = s.steps
        .slice(0, s.steps.findIndex((st) => st.as === "joined"))
        .filter((st) => st.op === "edit").length
      assert.equal(Object.keys(r.observations.joined.graph).length, editsBeforeJoin)
    }
  } finally {
    js.stop()
  }
})

test("JavaScript adapter preserves nested text vs str inside conflicted lists of maps (with counters and deletes)", async () => {
  const manifest = read(root + "versions.json")
  const js = new Adapter(manifest.adapters.javascript)
  try {
    await js.hello()
    await js.send({ op: "reset" })
    await js.send({ op: "create", doc: "a", actor: "aa" })
    await js.send({ op: "fork", doc: "b", from: "a", actor: "bb" })
    await js.send({
      op: "edit",
      doc: "a",
      do: [
        ["put", ["x"], { list: [] }],
        ["insert", ["x", 0], { counter: "1" }],
        ["inc", ["x", 0], "2"],
        ["insert", ["x", 1], { str: "drop" }],
        ["insert", ["x", 2], { map: {} }],
        ["put", ["x", 2, "t"], { text: "hello" }],
        ["put", ["x", 2, "s"], { str: "world" }],
        ["del", ["x", 1]],
        ["insert", ["x", 2], { list: [] }],
        ["insert", ["x", 2, 0], { map: {} }],
        ["put", ["x", 2, 0, "deep"], { text: "nested" }],
        ["put", ["x", 2, 0, "plain"], { str: "scalar" }],
      ],
    })
    await js.send({
      op: "edit",
      doc: "b",
      do: [
        ["put", ["x"], { list: [] }],
        ["insert", ["x", 0], { map: {} }],
        ["put", ["x", 0, "t"], { text: "bye" }],
      ],
    })
    await js.send({ op: "merge", doc: "a", from: "b" })
    const obs = await js.send({ op: "inspect", doc: "a" })
    assert.deepEqual(obs.conflicts["/x"]["1@aa"], {
      list: [
        { counter: "3" },
        { map: { s: { str: "world" }, t: { text: "hello" } } },
        { list: [{ map: { deep: { text: "nested" }, plain: { str: "scalar" } } }] },
      ],
    })
    assert.deepEqual(obs.conflicts["/x"]["1@bb"], {
      list: [{ map: { t: { text: "bye" } } }],
    })
  } finally {
    js.stop()
  }
})

test(
  "fixtures run --oracle rejects a candidate whose self-consistent encoder produces invalid bytes",
  { skip: !existsSync(root + read(root + "versions.json").adapters.rust.command[0]) },
  () => {
    const dir = mkdtempSync(tmpdir() + "/automerge-fixture-oracle-")
    const manifest = dir + "/manifest.json"
    const rust = read(root + "versions.json").adapters.rust
    // Valid change exports pass the independent witness. Only the saved document is bogus:
    // the candidate can read its own invalid bytes, but the external oracle cannot.
    const encodings = ["eeee", "eeef"].map(actor => {
      const body = changeBody([{ key: "__post_import" }], { actor })
      return { actor, hash: changeHash(body), bytes: chunk(1, body).toString("hex") }
    })
    const bogus = `
      const rl=require("node:readline").createInterface({input:process.stdin})
      const docs=new Map(), encodings=${JSON.stringify(encodings)}
      const empty=()=>({state:{},objects:{},conflicts:{},heads:[],graph:{},actors:{}})
      const post=({hash,actor})=>({state:{__post_import:{bool:true}},objects:{},conflicts:{},heads:[hash],graph:{[hash]:[]},actors:{[hash]:actor}})
      rl.on("line",l=>{
        const r=JSON.parse(l)
        if(r.op==="hello") return console.log(JSON.stringify({ok:{version:"1",protocol:2,capabilities:["core@1","binary@1","changes@1"]}}))
        if(r.op==="reset"){ docs.clear(); return console.log(JSON.stringify({ok:null})) }
        if(r.op==="create") docs.delete(r.doc)
        if(r.op==="load") docs.set(r.doc,encodings.find((_,i)=>r.data==="deadbeef0"+i))
        if(r.op==="edit") docs.set(r.doc,encodings[Number(r.doc==="changes")])
        if(r.op==="apply") docs.set(r.doc,encodings.find(e=>e.bytes===r.data[0]))
        const change=docs.get(r.doc)
        if(r.op==="save") return console.log(JSON.stringify({ok:"deadbeef0"+encodings.indexOf(change)}))
        if(r.op==="changes") return console.log(JSON.stringify({ok:change?[change.bytes]:[]}))
        if(r.op==="inspect") return console.log(JSON.stringify({ok:change?post(change):empty()}))
        console.log(JSON.stringify({ok:null}))
      })`
    writeFileSync(
      manifest,
      JSON.stringify({
        protocol: 2,
        adapters: {
          rust,
          bogus: { command: [process.execPath, "--input-type=commonjs", "-e", bogus], version: "1" },
        },
      }),
    )
    // Standalone passes because bogus decodes its own "deadbeef"
    const solo = spawnSync(
      process.execPath,
      [root + "automerge-eval", "fixtures", "run", "--manifest", manifest, "--adapter", "bogus", "--id", "atomic-01-empty", "--json"],
      { encoding: "utf8" },
    )
    assert.equal(solo.status, 0, solo.stderr)
    assert.equal(JSON.parse(solo.stdout).summary.passed, 1)

    // With --oracle rust, Rust rejects the bogus "deadbeef" bytes!
    const withOracle = spawnSync(
      process.execPath,
      [root + "automerge-eval", "fixtures", "run", "--manifest", manifest, "--adapter", "bogus", "--oracle", "rust", "--id", "atomic-01-empty", "--json"],
      { encoding: "utf8" },
    )
    assert.equal(withOracle.status, 1)
    assert.equal(JSON.parse(withOracle.stdout).results[0].status, "failed")
    assert.equal(JSON.parse(withOracle.stdout).results[0].operation.op, "oracle-verify-post-import-document")
  },
)

test(
  "fixtures run --oracle catches reversed or duplicated changes and reports fresh encoder operations",
  { skip: !existsSync(root + read(root + "versions.json").adapters.rust.command[0]) },
  () => {
    const dir = mkdtempSync(tmpdir() + "/automerge-fixture-order-")
    const manifest = dir + "/manifest.json"
    const rust = read(root + "versions.json").adapters.rust
    // Thin wrapper around the real JS adapter that injects one chosen export defect.
    const proxyPath = dir + "/proxy.cjs"
    writeFileSync(
      proxyPath,
      `
      const { spawn } = require("node:child_process")
      const rl = require("node:readline")
      const mode = process.argv[2]
      const child = spawn(process.execPath, ["adapters/javascript/main.js"], { stdio: ["pipe", "pipe", "inherit"] })
      const out = rl.createInterface({ input: child.stdout })
      const queue = []
      let resets = 0, savesA = 0, changesA = 0
      out.on("line", line => {
        const req = queue.shift()
        const rep = JSON.parse(line)
        if ("ok" in rep) {
          if (mode === "reverse" && req.op === "changes" && Array.isArray(rep.ok) && rep.ok.length > 1) {
            rep.ok = [...rep.ok].reverse()
          } else if (resets >= 2 && req.doc === "a") {
            if (req.op === "save" && ++savesA === 2 && mode === "bad-fresh-doc") rep.ok = "deadbeef"
            if (req.op === "changes" && ++changesA === 2) {
              if (mode === "dup-fresh") rep.ok = [...rep.ok, rep.ok[0]]
              if (mode === "bad-fresh-changes") rep.ok = ["deadbeef"]
            }
          }
        }
        console.log(JSON.stringify(rep))
      })
      rl.createInterface({ input: process.stdin }).on("line", line => {
        const req = JSON.parse(line)
        if (req.op === "reset") { resets++; savesA = 0; changesA = 0 }
        queue.push(req)
        child.stdin.write(line + "\\n")
      })
      `,
    )
    writeFileSync(
      manifest,
      JSON.stringify({
        protocol: 2,
        adapters: {
          rust,
          reversed: { command: [process.execPath, proxyPath, "reverse"], version: "3.6.0" },
          dupFresh: { command: [process.execPath, proxyPath, "dup-fresh"], version: "3.6.0" },
          badFreshDoc: { command: [process.execPath, proxyPath, "bad-fresh-doc"], version: "3.6.0" },
          badFreshChanges: { command: [process.execPath, proxyPath, "bad-fresh-changes"], version: "3.6.0" },
        },
      }),
    )
    const run = (adapter, id) => {
      const p = spawnSync(
        process.execPath,
        [root + "automerge-eval", "fixtures", "run", "--manifest", manifest, "--adapter", adapter, "--oracle", "rust", "--id", id, "--json"],
        { encoding: "utf8" },
      )
      return { status: p.status, result: JSON.parse(p.stdout).results[0] }
    }

    const rev = run("reversed", "atomic-07-counter")
    assert.equal(rev.status, 1)
    assert.equal(rev.result.status, "failed")
    assert.match(rev.result.path, /order\/0$/)
    assert.equal(rev.result.operation.op, "oracle-verify-post-import-changes")
    assert.equal(rev.result.step, undefined)

    const dup = run("dupFresh", "atomic-02-null-bool")
    assert.equal(dup.status, 1)
    assert.equal(dup.result.status, "failed")
    assert.equal(dup.result.path, "oracle/fresh/changes/count")
    assert.equal(dup.result.operation.op, "oracle-verify-fresh-changes")
    assert.equal(dup.result.step, undefined)

    const badDoc = run("badFreshDoc", "atomic-02-null-bool")
    assert.equal(badDoc.status, 1)
    assert.equal(badDoc.result.status, "failed")
    assert.equal(badDoc.result.operation.op, "oracle-verify-fresh-document")
    assert.equal(badDoc.result.step, undefined)

    const badCh = run("badFreshChanges", "atomic-02-null-bool")
    assert.equal(badCh.status, 1)
    assert.equal(badCh.result.status, "failed")
    assert.equal(badCh.result.operation.op, "oracle-verify-fresh-changes")
    assert.equal(badCh.result.step, undefined)
  },
)

test("validateScenario enforces numeric ranges and capabilities inside step.expect", () => {
  const mk = (expect) => ({
    format: 1,
    id: "expect-check",
    category: "core",
    description: "test",
    source: "test",
    basis: "invariant",
    steps: [
      { op: "create", doc: "a", actor: "aa" },
      { op: "check", doc: "a", as: "end", expect },
    ],
  })
  // Out-of-range int64 in expect.state
  assert.throws(() => validateScenario(mk({ state: { x: { int: "9223372036854775808" } } })), /out of range/)
  const needs = (expect, ...caps) => assert.deepEqual(validateScenario(mk(expect)).requires, ["core@1", ...caps].sort())
  needs({ state: { x: { int: "1" } } })
  needs({ state: { x: { uint: "1" } } }, "numeric64@1")
  needs({ state: { x: { f64: "3ff0000000000000" } } }, "numeric64@1")
  needs({ state: { l: { list: [{ text: "hi" }] } } }, "list@1", "text@1", "list-text@1")
  needs({ state: { l: { list: [{ map: { t: { text: "hi" } } }] } } }, "list@1", "text@1")
  needs({ conflicts: { "/c": { "1@aa": { counter: "1" }, "1@bb": { counter: "2" } } } }, "conflicts@1", "counter@1")
  // Direct text conflict candidate inside a list requires list-text@1 (both conflicts and conflictValues)
  const list = { l: { list: [{ int: "1" }] } }
  const inList = ["list@1", "text@1", "list-text@1"]
  needs({ state: list, conflicts: { "/l/0": { "1@aa": { int: "1" }, "1@bb": { text: "hi" } } } }, "conflicts@1", ...inList)
  needs({ state: list, conflictValues: { "/l/0": [{ int: "1" }, { text: "hi" }] } }, "conflict-values@1", ...inList)
  // Numeric map key "0" with a text conflict candidate must NOT require list-text@1
  needs(
    { state: { m: { map: { 0: { int: "1" } } } }, conflicts: { "/m/0": { "1@aa": { int: "1" }, "1@bb": { text: "hi" } } } },
    "conflicts@1", "text@1",
  )
  // Historical conflict on a numeric map key after replacing the map with a list must NOT require list-text@1
  assert.deepEqual(validateScenario({
    format: 1,
    id: "history-replace-container",
    category: "history",
    description: "Historical read of numeric map key after replacing map with list",
    source: "test",
    basis: "invariant",
    steps: [
      { op: "create", doc: "a", actor: "aa" },
      { op: "edit", doc: "a", do: [["put", ["x"], { map: {} }]] },
      { op: "fork", doc: "b", from: "a", actor: "bb" },
      { op: "edit", doc: "a", do: [["put", ["x", "0"], { int: "1" }]] },
      { op: "edit", doc: "b", do: [["put", ["x", "0"], { text: "hi" }]] },
      { op: "merge", doc: "a", from: "b" },
      { op: "check", doc: "a", as: "before" },
      { op: "edit", doc: "a", do: [["put", ["x"], { list: [] }]] },
      {
        op: "check",
        doc: "a",
        as: "past",
        at: "before",
        expect: { conflicts: { "/x/0": { "2@aa": { int: "1" }, "2@bb": { text: "hi" } } } },
      },
    ],
  }).requires, ["core@1", "list@1", "text@1", "history@1", "conflicts@1"].sort())
  // Map shifted to index 0 after deleting a preceding list must NOT require list-text@1
  assert.deepEqual(validateScenario({
    format: 1,
    id: "shifted-map-conflict",
    category: "conflicts",
    description: "Conflict inside a map shifted to index 0 after deleting preceding list",
    source: "test",
    basis: "invariant",
    steps: [
      { op: "create", doc: "a", actor: "aa" },
      {
        op: "edit",
        doc: "a",
        do: [
          ["put", ["items"], { list: [] }],
          ["insert", ["items", 0], { list: [] }],
          ["insert", ["items", 1], { map: {} }],
        ],
      },
      { op: "edit", doc: "a", do: [["del", ["items", 0]]] },
      { op: "fork", doc: "b", from: "a", actor: "bb" },
      { op: "edit", doc: "a", do: [["put", ["items", 0, "k"], { int: "1" }]] },
      { op: "edit", doc: "b", do: [["put", ["items", 0, "k"], { text: "hi" }]] },
      { op: "merge", doc: "a", from: "b" },
      {
        op: "check",
        doc: "a",
        as: "end",
        expect: { conflicts: { "/items/0/k": { "5@aa": { int: "1" }, "5@bb": { text: "hi" } } } },
      },
    ],
  }).requires, ["core@1", "list@1", "text@1", "conflicts@1"].sort())
})

test("compare escapes RFC 6901 key segments, focuses missing-key diffs and reports array lengths", () => {
  // Escaping keeps map keys "a/b" and "a~1b" distinct from nested path a -> b
  assert.throws(
    () => compare({ "a/b": 1 }, { "a/b": 2 }),
    (e) => e instanceof Difference && e.path === "$/a~1b",
  )
  assert.throws(
    () => compare({ "a~1b": 1 }, { "a~1b": 2 }),
    (e) => e instanceof Difference && e.path === "$/a~01b",
  )
  // Missing key on a multi-key object reports only the missing entry, not unrelated siblings
  assert.throws(
    () => compare({ keep: 1, other: 2, missing: 3 }, { keep: 1, other: 2 }),
    (e) =>
      e instanceof Difference &&
      e.path === "$/missing" &&
      JSON.stringify(e.expected) === '{"missing":3}' &&
      JSON.stringify(e.actual) === "{}",
  )
  // Array length mismatch reports /length
  assert.throws(
    () => compare([1, 2, 3], [1, 2]),
    (e) => e instanceof Difference && e.path === "$/length" && e.expected === 3 && e.actual === 2,
  )
})

test("verifyCoverageReport derives gaps and xfails from scenarios and catches lost capabilities on darwin and linux", () => {
  const mkReport = (results) => {
    const summary = {}
    for (const r of results) summary[r.status] = (summary[r.status] || 0) + 1
    return { format: 1, summary, results }
  }
  for (const [platform, adapters] of [
    ["darwin", ["rust", "javascript", "swift"]],
    ["linux", ["rust", "javascript"]],
  ]) {
    // Valid report with declared xfail and expected capability gaps
    const valid = mkReport([
      ...adapters.map((a) => ({
        id: "wide-numbers",
        adapters: [a],
        status: a === "javascript" ? "unsupported" : "passed",
        reason: a === "javascript" ? "numeric64@1" : undefined,
      })),
      ...adapters.map((a) => ({
        id: "concurrent-list",
        adapters: [a],
        status: a === "javascript" ? "expected-failure" : "passed",
      })),
    ])
    verifyCoverageReport(valid, { platform })

    // Lost capability (JS dropping binary@1) fails immediately
    assert.throws(
      () =>
        verifyCoverageReport(
          mkReport(
            adapters.map((a) => ({
              id: "portable-values",
              adapters: [a],
              status: a === "javascript" ? "unsupported" : "passed",
              reason: a === "javascript" ? "binary@1" : undefined,
            })),
          ),
          { platform },
        ),
      /unexplained missing capability binary@1/,
    )
    for (const id of ["values-42", "pastvalues-42"]) {
      const pairs = adapters.flatMap((a) => adapters.map((b) => ({ id, adapters: [a, b], status: "passed" })))
      verifyCoverageReport(mkReport(pairs), { platform })
      pairs.at(-1).status = "unsupported"
      pairs.at(-1).reason = "conflict-values@1"
      assert.throws(() => verifyCoverageReport(mkReport(pairs), { platform }), /distinct-value schedule must run/)
    }

    // Unsupported disjoint schedule fails on BOTH platforms (using JS numeric64@1)
    assert.throws(
      () =>
        verifyCoverageReport(
          mkReport(
            adapters.flatMap((x) =>
              adapters.map((y) => ({
                id: "disjoint-rich-42",
                adapters: [x, y],
                status: x === "javascript" ? "unsupported" : "passed",
                reason: x === "javascript" ? "numeric64@1" : undefined,
              })),
            ),
          ),
          { platform },
        ),
      /disjoint schedule must not be unsupported/,
    )
    // Unsupported disjoint profiled schedule (disjoint-seq-42) also fails
    assert.throws(
      () =>
        verifyCoverageReport(
          mkReport(
            adapters.map((a) => ({
              id: "disjoint-seq-42",
              adapters: [a],
              status: a === "javascript" ? "unsupported" : "passed",
              reason: a === "javascript" ? "numeric64@1" : undefined,
            })),
          ),
          { platform },
        ),
      /disjoint schedule must not be unsupported/,
    )
    // Generated schedule reporting an unrequired capability (numeric64@1 on rich-42) fails
    assert.throws(
      () =>
        verifyCoverageReport(
          mkReport(
            adapters.flatMap((x) =>
              adapters.map((y) => ({
                id: "rich-42",
                adapters: [x, y],
                status: x === "javascript" ? "unsupported" : "passed",
                reason: x === "javascript" ? "numeric64@1" : undefined,
              })),
            ),
          ),
          { platform },
        ),
      /not required by rich-42/,
    )
    // Unrecognized scenario ID fails even when every adapter reports passed
    assert.throws(
      () =>
        verifyCoverageReport(
          mkReport(
            adapters.map((a) => ({
              id: "unknown-passing-id",
              adapters: [a],
              status: "passed",
            })),
          ),
          { platform },
        ),
      /unrecognized scenario ID/,
    )
    // Unrecognized scenario ID reporting unsupported fails instead of bypassing requirement checks
    assert.throws(
      () =>
        verifyCoverageReport(
          mkReport(
            adapters.map((a) => ({
              id: "unknown-scenario-id",
              adapters: [a],
              status: a === "javascript" ? "unsupported" : "passed",
              reason: a === "javascript" ? "numeric64@1" : undefined,
            })),
          ),
          { platform },
        ),
      /unrecognized scenario ID/,
    )
    // Undeclared expected-failure fails immediately
    assert.throws(
      () =>
        verifyCoverageReport(
          mkReport(
            adapters.map((a) => ({
              id: "map-lifecycle",
              adapters: [a],
              status: a === "javascript" ? "expected-failure" : "passed",
            })),
          ),
          { platform },
        ),
      /unexpected expected-failure/,
    )
  }
})

test(
  "fixtures run --oracle attributes fresh save and changes rejections to their exact export operations",
  { skip: !existsSync(root + read(root + "versions.json").adapters.rust.command[0]) },
  () => {
    const dir = mkdtempSync(tmpdir() + "/automerge-fixture-export-err-")
    const manifest = dir + "/manifest.json"
    const rust = read(root + "versions.json").adapters.rust
    const proxyPath = dir + "/err-proxy.cjs"
    writeFileSync(
      proxyPath,
      `
      const { spawn } = require("node:child_process")
      const rl = require("node:readline")
      const mode = process.argv[2]
      const child = spawn(process.execPath, ["adapters/javascript/main.js"], { stdio: ["pipe", "pipe", "inherit"] })
      const out = rl.createInterface({ input: child.stdout })
      const queue = []
      let resets = 0, savesA = 0, changesA = 0
      out.on("line", line => {
        const req = queue.shift()
        const rep = JSON.parse(line)
        if ("ok" in rep && resets >= 2 && req.doc === "a") {
          if (req.op === "save" && ++savesA === 2 && mode === "reject-save") {
            console.log(JSON.stringify({ error: "save failed" })); return
          }
          if (req.op === "changes" && ++changesA === 2 && mode === "reject-changes") {
            console.log(JSON.stringify({ error: "changes failed" })); return
          }
        }
        console.log(JSON.stringify(rep))
      })
      rl.createInterface({ input: process.stdin }).on("line", line => {
        const req = JSON.parse(line)
        if (req.op === "reset") { resets++; savesA = 0; changesA = 0 }
        queue.push(req)
        child.stdin.write(line + "\\n")
      })
      `,
    )
    writeFileSync(
      manifest,
      JSON.stringify({
        protocol: 2,
        adapters: {
          rust,
          rejSave: { command: [process.execPath, proxyPath, "reject-save"], version: "3.6.0" },
          rejChanges: { command: [process.execPath, proxyPath, "reject-changes"], version: "3.6.0" },
        },
      }),
    )
    const run = (adapter) => {
      const p = spawnSync(
        process.execPath,
        [root + "automerge-eval", "fixtures", "run", "--manifest", manifest, "--adapter", adapter, "--oracle", "rust", "--id", "atomic-02-null-bool", "--json"],
        { encoding: "utf8" },
      )
      return { status: p.status, result: JSON.parse(p.stdout).results[0] }
    }
    const rSave = run("rejSave")
    assert.equal(rSave.status, 1)
    assert.equal(rSave.result.operation.op, "oracle-verify-fresh-save")
    assert.equal(rSave.result.step, undefined)

    const rCh = run("rejChanges")
    assert.equal(rCh.status, 1)
    assert.equal(rCh.result.operation.op, "oracle-verify-fresh-changes-export")
    assert.equal(rCh.result.step, undefined)
  },
)

test("generated predictions that rest on Automerge's choices are references", () => {
  const start = new Sequence()
  start.insert(0, "a", 1, "aa")
  start.insert(1, "b", 2, "aa")
  // Two writers insert without seeing each other, then merge.
  const merged = (i, j) => {
    const [x, y] = [start.clone(), start.clone()]
    x.insert(i, "x", 3, "aa")
    y.insert(j, "y", 3, "bb")
    x.merge(y)
    return x
  }
  assert.equal(start.isChoice(start.visible()), false)
  assert.equal(merged(0, 1).isChoice(merged(0, 1).visible()), false, "a stands between them")
  const same = merged(1, 1)
  assert.equal(same.isChoice(same.visible()), true)
  // Which one an index names depends on the order, so deleting one leaves a choice behind.
  same.delete(1)
  assert.equal(same.isChoice(same.visible()), true)
  assert.equal(same.clone().isChoice([]), true)
  let firm = 0
  for (let seed = 1; seed <= 50; seed++) {
    const { steps } = validateScenario(generate(seed, { profile: "conflicts" }))
    const predicted = steps.filter((s) => s.expect)
    firm += predicted.filter((s) => !s.basis).length
    for (const s of predicted) if (Object.keys(s.expect.conflicts).length) assert.equal(s.basis, "reference")
    // A reopened document must match the open one, whoever chose what it shows.
    for (const s of steps.filter((s) => s.op === "check" && s.same)) assert.equal(s.basis, undefined)
  }
  assert.ok(firm > 50, "some predictions rest on no choice")
})
