import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"

// Stand in for the six capture CLIs. Run the real shell coordinator and ballot exit check.
function nightly(t, exits = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "nightly-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const summary = join(cwd, "summary")
  const revision = "a".repeat(40)
  const review = "generated/swift-readiness"
  mkdirSync(join(cwd, "generated"))
  mkdirSync(join(cwd, "runner"))
  function stub(file, name, args, body = "") {
    writeFileSync(join(cwd, "runner", file), `
      require("node:assert/strict").deepEqual(process.argv.slice(2), ${JSON.stringify(args)})
      ${body}
      process.exitCode = ${exits[name] ?? 0}
    `)
  }
  const parent = `${review}/upgrade`
  writeFileSync(join(cwd, "runner/evidence.js"), `
    const args = process.argv.slice(2)
    if (args[0] === "capture") {
      require("node:assert/strict").deepEqual(args, ["capture", "${parent}"])
      process.exitCode = ${exits.upgrade ?? 0}
    } else {
      require("node:assert/strict").deepEqual(args, ["verify", "${parent}", "--evals-revision", "${revision}"])
      process.exitCode = ${exits.verify ?? 0}
    }
  `)
  for (const name of ["migration", "native", "attribution", "coverage", "checkpoints"]) {
    const dir = `${review}/${name}`
    stub(`swift-${name}.js`, name, ["capture", parent, dir], name === "migration" ? `
      const fs = require("node:fs")
      fs.mkdirSync("${dir}")
      fs.writeFileSync("${dir}/index.json", JSON.stringify({exitCode: ${exits.ballot ?? 0}}))` : "")
  }
  stub("swift-readiness.js", "render", [review, "--evals-revision", revision], `
    console.log("[Strict upgrade](upgrade/upgrade.json)\\nReplay from the recorded checkout: command\\nFull review")`)
  const run = spawnSync("bash", [resolve("runner/nightly-swift.sh")], { cwd, encoding: "utf8",
    env: { ...process.env, GITHUB_STEP_SUMMARY: summary, GITHUB_SHA: revision } })
  assert.equal(run.stderr, "")
  return { status: run.status, summary: readFileSync(summary, "utf8"), dir: join(cwd, review) }
}

test("nightly preserves raw review, summarizes without local links and retains the ballot gate", t => {
  for (const ballot of [0, 1]) {
    const run = nightly(t, { ballot })
    assert.equal(run.status, ballot)
    assert.match(run.summary, /Strict upgrade/)
    assert.doesNotMatch(run.summary, /upgrade.json|Full review/)
    assert.match(readFileSync(join(run.dir, "README.md"), "utf8"), /upgrade.json[\s\S]*Full review/)
    assert(run.summary.includes(`ballot: ${ballot}`))
  }
})

test("nightly continues after blocked upgrades and individual failures without clearing their exits", t => {
  for (const [part, code] of [["upgrade", 1], ["upgrade", 2], ["native", 2], ["checkpoints", 1], ["checkpoints", 2], ["render", 2]]) {
    const run = nightly(t, { [part]: code })
    assert.equal(run.status, 1)
    assert(run.summary.includes(`${part}: ${code}`))
    assert.match(run.summary, /migration: 0[\s\S]*native: [02][\s\S]*attribution: 0[\s\S]*coverage: 0[\s\S]*render:/)
  }
  const invalid = nightly(t, { verify: 2 })
  assert.equal(invalid.status, 1)
  assert.match(invalid.summary, /review unavailable[\s\S]*companions not run/)
  assert.doesNotMatch(invalid.summary, /coverage:|render:/)
})
