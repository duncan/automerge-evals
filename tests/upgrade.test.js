import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { classify, releasePolicy } from "../runner/upgrade.js"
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

const baseline = { name: "base", version: "1", revision: "abc" }
const candidate = { name: "next", version: "2", revision: "def" }
const peer = { name: "fixed", version: "3", revision: "789" }
const signature = {
  status: "expected-failure", step: 7, operation: { op: "check", doc: "a" },
  path: "after/state/k", expected: { int: "1" }, actual: { str: "1" },
}
const entry = {
  suite: "reader", id: "example", peer, signature,
  issue: "https://example.org/issues/1", reason: "The affected feature is disabled in this release.",
}
const review = { format: 1, baseline, candidate, accept: [entry] }
const regression = {
  suite: "reader", id: "example", peer: peer.name, transition: "regression", from: "passed",
  to: signature.status, after: { ...signature, error: "difference at " + signature.path },
}
const report = { baseline, candidate, peers: [peer], results: [regression], exitCode: 1 }

test("review is exact to the builds, direction, suite, case and observed assertion", () => {
  const decide = releasePolicy(review)
  assert.deepEqual(decide(report).accepted, [entry])
  assert.equal(decide(report).exitCode, 0)
  for (const change of [
    { baseline: { ...baseline, revision: "other" } },
    { candidate: { ...candidate, version: "other" } },
    { peers: [{ ...peer, revision: "other" }] },
    ...[{ suite: "writer" }, { suite: "self", peer: undefined }, { id: "other" }, { peer: "other" },
      { transition: "changed-failure" }, { transition: "coverage-lost", to: "unsupported" },
      { transition: "coverage-gained" }, { transition: "known-failure" },
      ...[{ step: 8 }, { operation: { op: "check", doc: "b" } }, { path: "other" },
        { status: "failed" }, { expected: null }, { actual: { str: "2" } }, { error: "rejected" },
      ].map((after) => ({ after: { ...regression.after, ...after } })),
    ].map((row) => ({ results: [{ ...regression, ...row }] })),
  ]) {
    const result = decide({ ...report, ...change })
    assert.equal(result.exitCode, 1, JSON.stringify(change))
    assert.equal(result.stale.length, 1)
    assert.deepEqual(result.accepted, [])
  }
  const extra = (row) => [regression, { ...regression, suite: "writer", ...row }]
  assert.equal(decide({ ...report, results: extra({}) }).exitCode, 1)
  assert.equal(decide({ ...report, exitCode: 2, results: extra({ transition: "infrastructure-error" }) }).exitCode, 2)
  const results = [{ ...regression, transition: "still-passing", to: "unexpected-pass", after: stale }]
  const result = decide({ ...report, results, exitCode: 0 })
  assert.deepEqual(result.resolved, [entry])
  assert.equal(result.exitCode, 0)
})

test("fixture imports cannot excuse their source scenarios or vice versa", () => {
  const { step, ...importFailure } = { ...signature, operation: { op: "import", doc: "changes" } }
  const fixture = { ...entry, suite: "fixture", signature: importFailure }
  delete fixture.peer
  const decide = releasePolicy({ ...review, accept: [fixture] })
  const row = { ...regression, peer: undefined, suite: "fixture",
    after: { ...importFailure, error: regression.after.error } }
  assert.deepEqual(decide({ ...report, results: [row] }).accepted, [fixture])
  const scenario = { ...regression, peer: undefined, suite: "scenario" }
  assert.equal(decide({ ...report, results: [scenario, row] }).exitCode, 1)
  assert.equal(decide({ ...report, results: [scenario] }).stale.length, 1)
})

test("reject incomplete, ambiguous or broad release reviews", () => {
  for (const change of [
    { format: 2 }, { accept: {} }, { extra: true }, { candidate: { ...candidate, revision: "*" } },
    { accept: [entry, { ...entry, signature: { ...signature, step: 8 } }] },
    ...[{ id: "*" }, { suite: "*" }, { suite: "scenario" }, { reason: " " }, { issue: "bug" },
      { peer: null }, { peer: { ...peer, version: "" } }, { extra: true }, { signature: {} },
      ...[{ step: 0 }, { path: "" }, { operation: {} }, { status: "unsupported" }, { extra: true }]
        .map((fields) => ({ signature: { ...signature, ...fields } })),
    ].map((fields) => ({ accept: [{ ...entry, ...fields }] })),
  ]) assert.throws(() => releasePolicy({ ...review, ...change }), /invalid accepted regressions/)
})

test("explicit release policy changes CLI verdict, not strict JSON evidence", (t) => {
  const dir = mkdtempSync(tmpdir() + "/review-")
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = dir + "/review.json"
  const args = [current, old, "--id", "patch-surviving-value"]
  const strict = run(...args, "--json")
  assert.equal(strict.status, 1)
  const raw = JSON.parse(strict.stdout)
  assert.equal(raw.policy, undefined)
  const [{ id, suite, after }] = raw.results
  const { step, operation, status, path, expected, actual, issue } = after
  const accept = [{ id, suite, signature: { step, operation, status, path, expected, actual }, issue, reason: entry.reason }]
  const policyFile = { format: 1, baseline: raw.baseline, candidate: raw.candidate, accept }
  const flag = ["--accepted-regressions", file]
  writeFileSync(file, JSON.stringify(policyFile))
  const allowed = run(...args, ...flag, "--json")
  assert.equal(allowed.status, 0, allowed.stderr)
  const { policy, ...evidence } = JSON.parse(allowed.stdout)
  assert.deepEqual(evidence, raw)
  assert.deepEqual(policy.accepted, accept)
  assert.equal(policy.exitCode, 0)
  assert.equal(policy.verdict, "allowed")
  assert.match(run(...args, ...flag).stdout, /Strict: Upgrade blocked\naccepted scenario patch-surviving-value: .*1745.*\nRelease policy: allowed/)

  // Even with the reviewed build metadata, losing a capability or crashing cannot match.
  const versions = read(root + "versions.json")
  const manifest = dir + "/versions.json"
  for (const [capabilities, code] of [[[], 1], [["core@1", "patches@1"], 2]]) {
    const hello = { protocol: 2, version: raw.candidate.version, capabilities }
    versions.builds[old].command = [process.execPath, "-e", `
      process.stdin.on('data', data => {
        const {op} = JSON.parse(data)
        if (op === 'create') process.exit(9)
        console.log(JSON.stringify({ok: op === 'hello' ? ${JSON.stringify(hello)} : null}))
      })`]
    writeFileSync(manifest, JSON.stringify(versions))
    const blocked = run(...args, ...flag, "--manifest", manifest, "--json")
    assert.equal(blocked.status, code, blocked.stderr)
    const result = JSON.parse(blocked.stdout)
    assert.equal(result.policy.exitCode, code)
    assert.equal(result.policy.stale.length, 1)
    if (code === 2) assert.match(result.results[0].after.crash, /exit 9 during create/)
    else assert.equal(result.results[0].transition, "coverage-lost")
  }
  accept[0].signature.actual = "different"
  writeFileSync(file, JSON.stringify(policyFile))
  const changed = run(...args, ...flag, "--json")
  assert.equal(changed.status, 1)
  assert.equal(JSON.parse(changed.stdout).policy.stale.length, 1)
  writeFileSync(file, JSON.stringify({ ...policyFile, accept: accept.concat(accept) }))
  const duplicate = run(...args, ...flag)
  assert.equal(duplicate.status, 2)
  assert.match(duplicate.stderr, /duplicate comparison/)
  assert.equal(run(...args, ...flag, ...flag).status, 2)
  assert.equal(spawnSync(process.execPath, [root + "automerge-eval", "validate", ...flag]).status, 2)
})
