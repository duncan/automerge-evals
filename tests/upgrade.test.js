import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { classify } from "../runner/upgrade.js"
import { read, root } from "../runner/schema.js"

const pass = { status: "passed" }
const known = { status: "expected-failure", operation: { op: "check" }, path: "after/state", actual: 1, error: "difference" }
const fail = { ...known, status: "failed" }
const stale = { status: "failed", reason: "unexpected pass: known bug" }
const unsupported = { status: "unsupported" }
const crash = { status: "infrastructure-error" }

test("upgrade measures behavior separately from the maintenance of xfails", () => {
  assert.equal(classify(pass, known), "regression")
  assert.equal(classify(stale, fail), "regression")
  assert.equal(classify(fail, pass), "fix")
  assert.equal(classify(known, stale), "fix")
  assert.equal(classify(known, { ...known, reason: "new wording" }), "known-failure")
  assert.equal(classify(known, fail), "unrecognized-failure")
  assert.equal(classify(known, { ...fail, actual: 2 }), "changed-failure")
  assert.equal(classify(known, { ...known, path: "before/state" }), "changed-failure")
  assert.equal(classify(fail, { ...fail, error: "another rejection" }), "changed-failure")
  assert.equal(classify(known, unsupported), "coverage-lost")
  assert.equal(classify(unsupported, fail), "coverage-gained")
  assert.equal(classify(unsupported, { status: "skipped" }), "not-run")
  assert.equal(classify(crash, pass), "infrastructure-error")
  assert.equal(classify(pass, crash), "infrastructure-error")
})

const old = "javascript-3.5.0", current = "javascript"
function run(baseline, candidate, ...args) {
  return spawnSync(process.execPath,
    [root + "automerge-eval", "upgrade", "--baseline", baseline, "--candidate", candidate, ...args],
    { encoding: "utf8" })
}

test("upgrade runs pinned builds, keeping the peer fixed and fixture imports separate", () => {
  const child = run(old, current, "--peer", current, "--json")
  assert.equal(child.status, 0, child.stderr)
  const { baseline, candidate, results } = JSON.parse(child.stdout)
  assert.equal(baseline.version, "3.5.0")
  assert.equal(candidate.version, "3.6.0")
  const rows = (id) => results.filter((r) => r.id === id)
  assert.deepEqual(rows("atomic-01-empty").map((r) => r.suite), ["scenario", "fixture"])
  const shifted = rows("shifted-history")
  assert.deepEqual(shifted.map((r) => [r.suite, r.transition, r.before.adapters]), [
    ["self", "fix", [old, old]],
    ["writer", "still-passing", [old, current]],
    ["reader", "fix", [current, old]],
  ])
  assert.match(shifted[2].after.reproduce, /interop --id shifted-history --pair javascript,javascript/)
  const reverse = run(current, old, "--id", "mark-history")
  assert.equal(reverse.status, 1)
  assert.match(reverse.stdout, /regression scenario mark-history: passed -> expected-failure/)
})

test("a candidate sharing the baseline xfail can unexpectedly pass; broken builds cannot", (t) => {
  const dir = mkdtempSync(tmpdir() + "/upgrade-")
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = dir + "/versions.json"
  const { adapters, builds } = read(root + "versions.json")
  const candidate = { ...adapters.javascript, family: old }
  writeFileSync(file, JSON.stringify({
    protocol: 2,
    adapters: { [old]: { ...builds[old], family: undefined } },
    builds: { next: candidate, broken: { ...candidate, version: "wrong" } },
  }))
  const args = ["--manifest", file, "--json", "--id", "mark-history"]
  const fixed = run(old, "next", ...args)
  assert.equal(fixed.status, 0, fixed.stderr)
  const [row] = JSON.parse(fixed.stdout).results
  assert.equal(row.transition, "fix")
  assert.equal(row.to, "unexpected-pass")
  assert.equal(row.after.status, "failed")
  assert.ok(row.after.reproduce.includes(file))
  const broken = run("broken", "next", ...args)
  assert.equal(broken.status, 2)
  assert.deepEqual(JSON.parse(broken.stdout).summary, { "infrastructure-error": 1 })
  assert.equal(run(old, "missing", ...args).status, 2)
  assert.equal(run(old, current, "--id", "nonexistent").status, 2)
})

test("upgrade gates lost coverage and newly exercised failures, not gains alone", (t) => {
  const dir = mkdtempSync(tmpdir() + "/coverage-")
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = dir + "/versions.json"
  const manifest = read(root + "versions.json")
  manifest.adapters.partial = {
    version: "test",
    command: [process.execPath, "-e", `
      process.stdin.once('data', () => console.log(JSON.stringify({ok:{protocol:2, version:'test', capabilities:[]}})))`],
  }
  // 3.5.0 without its build-specific xfail.
  manifest.builds.unlisted = manifest.builds[old]
  writeFileSync(file, JSON.stringify(manifest))
  const args = ["--manifest", file, "--id", "mark-history", "--json"]
  for (const [a, b, status, transition] of [
    [current, "partial", 1, "coverage-lost"],
    ["partial", current, 0, "coverage-gained"],
    ["partial", "unlisted", 1, "coverage-gained"],
  ]) {
    const child = run(a, b, ...args)
    assert.equal(child.status, status, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout).summary, { [transition]: 1 })
  }
  const none = run(old, current, "--id", "wide-numbers", "--json")
  assert.equal(none.status, 2)
  assert.deepEqual(JSON.parse(none.stdout).summary, { "not-run": 2 })
})
