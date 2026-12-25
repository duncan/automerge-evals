import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { Adapter } from "../runner/adapter.js"
import { evaluate } from "../runner/evaluate.js"
import { render, replaceTable } from "../runner/results.js"
import { read, root, validateScenario } from "../runner/schema.js"

const example = () => read(root + "scenarios/core/map-lifecycle.json")
const issue = "https://github.com/automerge/automerge/issues/1839"

test("older builds share a known failure unless they have their own entry", async () => {
  const peer = `
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const {op}=JSON.parse(line)
      console.log(JSON.stringify(op==="inspect"?{error:"missing ops"}:
        {ok:op==="hello"?{version:"1",protocol:2,capabilities:["core@1"]}:null}))
    })`
  const command = [process.execPath, "--input-type=commonjs", "-e", peer]
  const pool = new Map([
    ["lib", new Adapter({ command, version: "1" })],
    ["lib-1", new Adapter({ command, version: "1", family: "lib" })],
  ])
  const known = { step: 4, reject: "missing ops", reason: "known", issue }
  const run = (name, xfail) => evaluate(validateScenario({ ...example(), xfail }), [name], pool)
  try {
    for (const name of pool.keys()) {
      const r = await run(name, { lib: known })
      assert.equal(r.status, "expected-failure")
      assert.equal(r.issue, issue)
    }
    // An entry for one build neither excuses the others nor yields to the shared one.
    assert.equal((await run("lib", { "lib-1": known })).status, "failed")
    assert.equal((await run("lib-1", { "lib-1": known })).status, "expected-failure")
    // null records that one build no longer has the shared failure.
    assert.equal((await run("lib-1", { lib: known, "lib-1": null })).status, "failed")
    assert.equal((await run("lib", { lib: known, "lib-1": null })).status, "expected-failure")
    const stale = { ...known, reject: "something else" }
    assert.equal((await run("lib-1", { lib: known, "lib-1": stale })).status, "failed")
  } finally {
    for (const a of pool.values()) a.stop()
  }
})

test("an interop entry for one build covers every build on the other side", async () => {
  const peer = `
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const {op}=JSON.parse(line)
      console.log(JSON.stringify(op==="inspect"?{error:"missing ops"}:
        {ok:op==="hello"?{version:"1",protocol:2,capabilities:["core@1"]}:null}))
    })`
  const command = [process.execPath, "--input-type=commonjs", "-e", peer]
  const pool = new Map(
    [["w"], ["w-1", "w"], ["r"], ["r-1", "r"]].map(([name, family]) => [name, new Adapter({ command, version: "1", family })]),
  )
  const known = { step: 4, reject: "missing ops", reason: "known" }
  const run = async (xfail, ...pair) =>
    (await evaluate(validateScenario({ ...example(), xfail }), pair, pool)).status
  try {
    for (const w of ["w", "w-1"])
      for (const r of ["r", "r-1"]) {
        assert.equal(await run({ "w->r": known }, w, r), "expected-failure")
        assert.equal(await run({ "w->r": known, "w-1->r": null }, w, r), w === "w-1" ? "failed" : "expected-failure")
        assert.equal(await run({ "w->r": known, "w->r-1": null }, w, r), r === "r-1" ? "failed" : "expected-failure")
      }
    const split = { "w-1->r": null, "w->r-1": known }
    await assert.rejects(run(split, "w-1", "r-1"), /disagree. Add w-1->r-1/)
    assert.equal(await run({ ...split, "w-1->r-1": known }, "w-1", "r-1"), "expected-failure")
    assert.equal(await run({ "w-1->r": null, "w->r-1": null, "w->r": known }, "w-1", "r-1"), "failed")
  } finally {
    for (const a of pool.values()) a.stop()
  }
})

test("older builds run only when named or with --versions", () => {
  const dir = mkdtempSync(tmpdir() + "/automerge-versions-")
  const entry = { command: [process.execPath, "-e", ""], version: "test" }
  const run = (manifest, ...args) => {
    writeFileSync(dir + "/manifest.json", JSON.stringify({ protocol: 2, ...manifest }))
    writeFileSync(dir + "/case.json", JSON.stringify({ ...example(), skip: "test selection only" }))
    return spawnSync(
      process.execPath,
      [root + "automerge-eval", "replay", dir + "/case.json", "--manifest", dir + "/manifest.json", "--json", ...args],
      { encoding: "utf8" },
    )
  }
  const manifest = { adapters: { lib: entry }, builds: { "lib-1": { ...entry, family: "lib" } } }
  const names = (...args) => JSON.parse(run(manifest, ...args).stdout).results.flatMap((r) => r.adapters)
  assert.deepEqual(names(), ["lib"])
  assert.deepEqual(names("--all"), ["lib"])
  assert.deepEqual(names("--versions"), ["lib", "lib-1"])
  assert.deepEqual(names("--adapter", "lib-1"), ["lib-1"])
  assert.match(run(manifest, "--versions", "--all").stderr, /choose just one/)
  assert.match(run({ ...manifest, builds: { lib: entry } }).stderr, /build repeats adapter lib/)
  assert.match(run({ ...manifest, builds: { "lib-1": { ...entry, family: "lob" } } }).stderr, /unknown family lob/)
  assert.match(run({ ...manifest, builds: { "lib-1": entry } }).stderr, /unknown family undefined/)
  // A build runs only where its family does, unless it declares its own platforms.
  const elsewhere = { ...entry, platforms: ["none"] }
  const adapters = { lib: elsewhere, other: entry }
  const old = { ...entry, family: "lib" }
  const on = (builds) => JSON.parse(run({ adapters, builds }, "--versions").stdout).results.flatMap((r) => r.adapters)
  assert.deepEqual(on({ "lib-1": old }), ["other"])
  assert.deepEqual(on({ "lib-1": { ...old, platforms: [process.platform] } }), ["other", "lib-1"])
})

const manifest = {
  adapters: { lib: { version: "2" } },
  builds: { "lib-1": { version: "1", family: "lib" } },
}
const result = (id, adapters, status = "passed", rest = {}) => ({ id, adapters, status, ...rest })
const suites = (...extra) => [
  [result("a", ["lib"]), result("a", ["lib-1"]), ...extra],
  [result("b", ["lib", "lib"]), result("b", ["lib", "lib-1"], "unsupported"), result("b", ["lib-1", "lib"]), result("b", ["lib-1", "lib-1"])],
  [result("c", ["lib"]), result("c", ["lib-1"], "unsupported")],
]

test("the results table counts each status apart and links known failures", () => {
  const reason = "returns Set<Value>"
  const table = render(manifest, suites(result("d", ["lib-1"], "expected-failure", { reason, issue })))
  assert.match(table, /\| lib \| 2 \| 1 passed \| 1 passed \|/)
  assert.match(table, /\| lib \| 1 \| 1 passed, 1 known failure \| 0 passed, 1 unsupported \|/)
  // Each exchange counts once, for its writer and its reader.
  assert.match(table, /\| \*\*lib 2\*\* \| 1 passed \| 0 passed, 1 unsupported \|/)
  assert.match(table, /\| \*\*lib 1\*\* \| 1 passed \| 1 passed \|/)
  assert.ok(table.includes("* `d` · returns Set&lt;Value> ([automerge/automerge#1839](" + issue + "))"))
})

test("the results table never publishes a failure or drops a build", () => {
  for (const status of ["failed", "infrastructure-error", "skipped"])
    assert.throws(() => render(manifest, suites(result("d", ["lib"], status))), /cannot publish/)
  assert.throws(() => render({ ...manifest, builds: { old: { version: "1", family: "gone" } } }, suites()), /unknown family/)
  assert.throws(() => render({ adapters: { ...manifest.adapters, more: { version: "1" } } }, suites()), /no results for more/)
})

test("the head table lists failures instead of refusing them", () => {
  const failure = { reason: "unexpected pass: Set<Value>", reproduce: "./automerge-eval run --id d --adapter lib-1" }
  const table = render(manifest, suites(result("d", ["lib-1"], "failed", failure)), { failures: true })
  assert.match(table, /\| lib \| 1 \| 1 passed, 1 \*\*failed\*\* \|/)
  assert.match(table, /\| lib \| 2 \| 1 passed \|/)
  assert.ok(table.endsWith("Failures:\n\n* `" + failure.reproduce + "` · failed: unexpected pass: Set&lt;Value>"))
})

test("the head table explains differences and crashes, and counts skips apart", () => {
  const extra = [
    result("d", ["lib"], "failed", { error: "difference at end/state", reproduce: "run d" }),
    result("e", ["lib"], "infrastructure-error", { error: "adapter exited\n1", reproduce: "run e" }),
    result("f", ["lib"], "skipped", { reason: "deferred", reproduce: "run f" }),
  ]
  const table = render(manifest, suites(...extra), { failures: true })
  assert.match(table, /\| lib \| 2 \| 1 passed, 2 \*\*failed\*\*, 1 skipped \|/)
  assert.ok(
    table.endsWith(
      "Failures:\n\n* `run d` · failed: difference at end/state\n* `run e` · infrastructure-error: adapter exited 1",
    ),
  )
})

test("the results table replaces only the marked section", () => {
  const text = "before\n<!-- results:start -->\nold\n<!-- results:end -->\nafter\n"
  assert.equal(replaceTable(text, "new"), text.replace("old", "new"))
  assert.equal(replaceTable(replaceTable(text, "x"), "old"), text)
  assert.throws(() => replaceTable("no markers", "new"), /markers/)
  assert.throws(() => replaceTable(text + text, "new"), /markers/)
})

test("adapters report the release pinned for each build", async () => {
  const { adapters, builds } = read(root + "versions.json")
  for (const [name, build] of Object.entries(builds)) {
    assert.ok(adapters[build.family], name)
    assert.ok(name === build.family + "-" + build.version, name)
    if (!existsSync(root + build.command[0]) && build.command[0] !== "node") continue
    const adapter = new Adapter(build)
    try {
      assert.equal((await adapter.hello()).version, build.version)
    } finally {
      adapter.stop()
    }
  }
})
