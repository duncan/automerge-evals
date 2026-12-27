import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { evidenceContext } from "../runner/evidence.js"
import { derive, verify } from "../runner/swift-native.js"
import { bundle } from "./readiness-inputs.js"

const json = value => Buffer.from(JSON.stringify(value, null, 2) + "\n")
function probe() {
  const both = { current: [456, 789], atConflict: [456, 789] }
  const resolved = { current: [7], atConflict: [456, 789] }
  return {
    rawDate: { inputMs: -905182979877, returnedMs: -905182979876 },
    objectAfterMerge: { before: "first", after: "second", equal: false, originalHandleText: "💡" },
    loadedTextEncoding: "unicodeScalar", equalAssignments: { heads: 2, values: [7] },
    unicodeMarkNames: { direct: [{ name: "e\u0301", scalars: [101, 769], value: "Int(2)" }],
      textPatches: [{ splice: "x", marks: [] }, { mark: [] }] },
    "conflict-reload": { changes: both, document: both },
    "historical-conflict": { changes: resolved, document: { ...resolved, atConflict: [789] } },
  }
}
function example(t, exitCode = 0) {
  const { dir: source } = bundle(t)
  const dir = mkdtempSync(join(tmpdir(), "native-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const raw = { "swift-api.json": exitCode ? Buffer.from("partial") : json(probe()),
    "stderr.txt": Buffer.from("diagnostic"), "process.json": json({ exitCode, signal: null }) }
  const reports = derive(evidenceContext(source), raw)
  const write = (name, bytes) => writeFileSync(join(dir, name), bytes)
  for (const [name, bytes] of Object.entries(raw)) write(name, bytes)
  for (const [name, report] of Object.entries(reports)) write(`${name}.json`, json(report))
  return { source, dir, write, read: () => verify(source, dir) }
}

test("native checks distinguish observations, fixture invariants, unavailable probes and process errors", t => {
  const reports = example(t).read()
  const { checks } = reports.swift
  assert.equal(checks.length, 7)
  assert.equal(checks.filter(c => c.status === "observation-only").length, 5)
  assert.equal(checks.find(c => c.id === "rawDate").observation.returnedMs, -905182979876)
  assert.equal(checks.find(c => c.id === "conflict-reload").status, "passed")
  assert.equal(checks.find(c => c.id === "historical-conflict").status, "failed")
  assert.equal(reports["swift-fork"].status, "unavailable")
  assert.deepEqual(reports["swift-fork"].checks, [])
  const error = example(t, 1).read().swift
  assert.equal(error.status, "error")
  assert(error.checks.every(c => c.status === "not-run" && !("observation" in c)))
})

test("offline verification binds exact bundle, build and raw bytes, recomputes every result", t => {
  const { source, dir, write, read } = example(t)
  const { swift, "swift-fork": fork } = read()
  for (const change of [r => r.format = "future", r => r.binarySha256 = "other", r => r.build.revision = "other",
    r => r.probe.command[0] = "other", r => r.probe.revision = "other", r => r.checks.push(r.checks[0]),
    r => r.checks[0].revision++, r => r.checks[0].inputs.inputMs++, r => r.checks[0].observation.returnedMs++,
    r => r.checks.at(-1).expectation.basis = "observed", r => r.checks.at(-1).status = "passed"]) {
    const altered = structuredClone(swift)
    change(altered)
    write("swift.json", json(altered))
    assert.throws(read, /inconsistent native evidence/)
  }
  write("swift.json", json(swift))
  write("swift-fork.json", json({ ...fork, checks: swift.checks }))
  assert.throws(read, /swift-fork/)
  write("swift-fork.json", json(fork))
  appendFileSync(join(dir, "swift-api.json"), " ")
  assert.throws(read, /inconsistent native evidence/)
  write("swift-api.json", json(probe()))
  appendFileSync(join(source, "index.json"), " ")
  assert.throws(read, /inconsistent native evidence/)
})

test("malformed successful output cannot generate a native report", t => {
  const context = evidenceContext(bundle(t).dir)
  for (const change of [p => delete p.equalAssignments, p => p.rawDate.inputMs++, p => p.loadedTextEncoding = 1,
    p => p.unicodeMarkNames.direct[0].name = "é", p => p["conflict-reload"].changes.current = ["456"],
    p => p.unicodeMarkNames.textPatches.push({ unexpected: true }), p => p.extra = true]) {
    const data = probe()
    change(data)
    assert.throws(() => derive(context, { "process.json": json({ exitCode: 0, signal: null }),
      "swift-api.json": json(data), "stderr.txt": Buffer.alloc(0) }), /invalid Swift probe|inconsistent Swift mark/)
  }
})
