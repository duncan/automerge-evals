// Both pinned products exhibit #1847. Check their *failed* CLI reports, not
// an adjusted score. An improvement should also trigger review of the pins.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { listCounterVectors } from "../runner/list-counter-changes.js"

const probes = {
  "counted-once": ["efdeca8820638019d822c83cca6a01d76a47cc5e913bf97e875ebd22facdeaa5", "d67f1247d24c104451cb7436da2d47b56baaa14cefb81aae6f055526a669c01e"],
  "zero-once": ["e02a989ba342609a673fa616dbbca0c002c10e49135ca50baea8a16fd35e3af8", "c095ebc835a3bd7c33448b658fc3fc23c3202ef6d28cade4ad48e36525d76d51"],
}
function hash(batch) {
  assert.equal(batch.length, 1)
  const digest = createHash("sha256").update(Buffer.from(batch[0], "hex").subarray(8)).digest("hex")
  assert.ok(batch[0].startsWith(`856f4a83${digest.slice(0, 8)}01`))
  return digest
}

for (const adapter of ["rust", "javascript"]) {
  const js = adapter === "javascript"
  const run = spawnSync("./automerge-eval", ["list-counter-changes", "--adapter", adapter, "--seed", "42", "--json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
  assert.equal(run.status, 1)
  const report = JSON.parse(run.stdout)
  assert.equal(report.status, "failed")
  assert.equal(report.adapter, adapter)
  assert.equal(report.version, js ? "3.6.0" : "0.13.0")
  assert.equal(report.passed, js ? 36 : 44)
  assert.equal(report.scheduled, 48)
  assert.equal(report.results.length, report.scheduled)
  const rejected = ["edit", "edit: request rejected"]
  const issues = js ? {
    "hidden-counter": rejected, "emptied-slot": rejected,
    "partial-late": ["inspect", "difference at $/state/a~1~0/list/1/counter"],
    "typed-insert": ["delta", "difference at $/delta/0"],
  } : {}
  let i = 0
  for (const { id } of listCounterVectors(42)) for (const ref of ["rust", "javascript"]) {
    const author = report.results[i++], receiver = report.results[i++]
    assert.deepEqual([receiver.id, receiver.reader, receiver.writer, receiver.status], [id, "candidate", ref, "passed"])
    assert.deepEqual([author.id, author.writer, author.reader], [id, "candidate", ref])
    if (probes[id]) {
      assert.deepEqual([hash(author.probe.expected), hash(author.probe.actual)], probes[id])
      assert.deepEqual(receiver.follow, author.probe.expected)
      issues[id] = ["inspect", js ? "difference at $/conflicts/~1a~01~00~11" : "difference at $/state/a~1~0/list/1/bool"]
    }
    if (issues[id]) {
      const [step, message] = issues[id]
      assert.deepEqual([author.status, author.stage, author.error], ["failed", `candidate:next:0:${step}`, message])
    } else assert.equal(author.status, "passed")
  }
  assert.equal(i, report.scheduled)
  console.log(`${adapter} ${report.version}: ${report.status}, ${report.passed}/${report.scheduled} passed`)
}
