import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { adapters } from "../runner/coverage.js"

function result(id, names, reason) {
  return {
    id,
    adapters: names,
    versions: names.map((name) => adapters[name].version),
    status: reason ? "unsupported" : "passed",
    reason,
  }
}

function artifact() {
  const dir = mkdtempSync(join(tmpdir(), "automerge-coverage-"))
  function save(file, results) {
    writeFileSync(join(dir, file + ".json"), JSON.stringify({ format: 1, results }))
  }
  const names = ["rust", "javascript"]
  const pairs = names.flatMap((a) => names.map((b) => [a, b]))
  save("behavior", [result("basic", ["rust"]), result("wide", ["javascript"], "numeric64@1")])
  save("reference", names.map((name) => result("portable", [name])))
  save("interop", pairs.map((pair) => result("exchange", pair)))
  for (const file of ["random", "values", "pastvalues", "disjoint"]) {
    save(file, pairs.map((pair) => ({ ...result(file + "-42", pair), seed: 42 })))
  }
  function render(name) {
    return spawnSync(process.execPath, ["adapters/" + name + "/report.js", dir], { encoding: "utf8" })
  }
  return { save, render }
}

test("two-adapter reports include both directions and count self-pairs once without Swift", () => {
  const { render } = artifact()
  for (const name of ["rust", "javascript"]) {
    const { stdout, status, stderr } = render(name)
    assert.equal(status, 0, stderr)
    assert.ok(stdout.includes(adapters[name].revision))
    assert.match(stdout, /\| Interoperability \| 3 \| 0 \|/)
    assert.match(stdout, /\| Disjoint scalar keys \(1 seed\) \| 3 \| 0 \|/)
    assert.match(stdout, /\| Shared scalar keys, distinct values \(1 seed\) \| 3 \| 0 \|/)
    assert.match(stdout, /\| Historical distinct values \(1 seed\) \| 3 \| 0 \|/)
    assert.doesNotMatch(stdout, /values-42/)
    assert.doesNotMatch(stdout, /Swift/)
    if (name === "rust") assert.doesNotMatch(stdout, /numeric64@1/)
    else assert.match(stdout, /numeric64@1.*wide/)
  }
})

test("unsupported pairings stay separate from an adapter's own gaps", () => {
  const { save, render } = artifact()
  save("interop", [
    result("conflict", ["rust", "swift"], "conflicts@1"),
    result("conflict", ["swift", "rust"], "conflicts@1"),
    result("conflict", ["rust", "rust"]),
  ])
  const { status, stdout, stderr } = render("rust")
  assert.equal(status, 0, stderr)
  assert.match(stdout, /\| Interoperability \| 1 \| 2 \|/)
  assert.match(stdout, /No unsupported single-adapter/)
  assert.match(stdout, /Unsupported pairings[\s\S]*Swift.*conflicts@1.*conflict/)
  assert.doesNotMatch(stdout, /\*\*Interoperability\*\*.*conflict/)
})

test("reporting rejects missing cases and version drift and surfaces failures", () => {
  const { save, render } = artifact()
  save("behavior", [result("basic", ["javascript"])])
  assert.match(render("rust").stderr, /Missing Rust results/)
  save("behavior", [{ ...result("basic", ["rust"]), versions: ["old"] }])
  assert.match(render("rust").stderr, /version mismatch/)
  save("behavior", [{
    ...result("basic", ["rust"]), status: "failed", error: "wrong value", reproduce: "run basic",
  }])
  const run = render("rust")
  assert.equal(run.status, 1)
  assert.match(run.stdout, /run basic.*wrong value/)
})
