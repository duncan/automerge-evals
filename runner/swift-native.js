// Companion evidence only. No wire calls, upgrades or fork probe emulation.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import Ajv from "ajv"
import { evidenceContext } from "./evidence.js"
import { root } from "./schema.js"

const command = ["adapters/swift/.build/debug/automerge-eval-swift", "--probe"]
const probe = "adapters/swift/Sources/Probes.swift"
// Review check revisions before accepting different probe code or fixture bytes.
const pins = {
  [probe]: "729a2dfcb942f698782b0d20968d8d396b3e99555b47e5eab41801a2589eec13",
  "fixtures/conflict-reload.json": "054fc45bdf91674e44f24f1b061371a23e42c7d7fd4b63f94ec7b69ef0e93ff1",
  "fixtures/historical-conflict.json": "425f38f153643b975404e8fbc67ef298c0c2d7e047b8ebe9e87ecb7eb8e50b7d",
}
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
const json = value => JSON.stringify(value, null, 2) + "\n"
const parse = bytes => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))

// Validate the producer's shape, not whether we like the observations.
const record = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false })
const array = items => ({ type: "array", items })
const string = { type: "string" }
const integer = { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }
const marks = array(record({ name: string, scalars: array(integer), value: string }))
const patch = { oneOf: [record({ splice: string, marks }), record({ mark: marks })] }
const candidates = record({ current: array(integer), atConflict: array(integer) })
const imported = record({ document: candidates, changes: candidates })
const inputMs = -905182979877
const validate = new Ajv().compile(record({
  rawDate: record({ inputMs: { const: inputMs }, returnedMs: integer }),
  objectAfterMerge: record({ before: string, after: string, equal: { type: "boolean" }, originalHandleText: string }),
  loadedTextEncoding: { type: "string", minLength: 1 },
  equalAssignments: record({ heads: { ...integer, minimum: 0 }, values: array(integer) }),
  unicodeMarkNames: record({ direct: marks, textPatches: array(patch) }),
  "conflict-reload": imported,
  "historical-conflict": imported,
}))

function observations(bytes) {
  const data = parse(bytes)
  assert(validate(data), `invalid Swift probe: ${JSON.stringify(validate.errors)}`)
  const { direct, textPatches } = data.unicodeMarkNames
  for (const { name, scalars } of [...direct, ...textPatches.flatMap(p => p.mark ?? p.marks)])
    assert.deepEqual(scalars, Array.from(name, c => c.codePointAt(0)), "inconsistent Swift mark scalars")
  return data
}

function fixture(id, category, current) {
  const path = `fixtures/${id}.json`
  const values = { current, atConflict: [456, 789] }
  return { id, revision: 1, inputs: { path, sha256: pins[path], key: "x", changesActor: "cc" },
    expectation: { basis: "invariant", source: `scenarios/${category}/${id}.json`,
      expected: { document: values, changes: values } } }
}
const merged = { actor: "ff", t: "💡", inputMs, peer: "01", other: true }
const checks = [
  { id: "rawDate", revision: 1, inputs: merged },
  { id: "objectAfterMerge", revision: 1, inputs: merged },
  { id: "loadedTextEncoding", revision: 1, inputs: merged },
  { id: "equalAssignments", revision: 1, inputs: { actors: ["aa", "bb"], x: 7 } },
  { id: "unicodeMarkNames", revision: 1, inputs: { actor: "aa", t: "x", expand: "none",
    marks: [{ name: "\u00e9", value: 1 }, { name: "e\u0301", value: 2 }] } },
  fixture("conflict-reload", "persistence", [456, 789]),
  fixture("historical-conflict", "history", [7]),
]

const rawNames = ["swift-api.json", "stderr.txt", "process.json"]
export function derive({ index, indexSha256 }, raw) {
  for (const name of rawNames) assert(Buffer.isBuffer(raw[name]), `missing raw probe file: ${name}`)
  const { exitCode, signal } = parse(raw["process.json"])
  assert.equal(raw["process.json"].toString(), json({ exitCode, signal }), "invalid probe process record")
  assert(signal === null ? Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 :
    exitCode === null && typeof signal === "string" && /^SIG[A-Z0-9]+$/.test(signal), "invalid probe exit")
  const data = exitCode === 0 ? observations(raw["swift-api.json"]) : null
  const identity = name => ({ format: "swift-native/v1", evalsRevision: index.evalsRevision, indexSha256,
    name, build: index.builds[name], binarySha256: index.binaryDigests[name] })
  const swift = { ...identity("swift"), status: data ? "completed" : "error",
    probe: { path: probe, revision: index.evalsRevision, sha256: pins[probe], command, exitCode, signal },
    sha256: Object.fromEntries(Object.entries(raw).map(([name, bytes]) => [name, sha256(bytes)])),
    checks: checks.map(check => {
      if (!data) return { ...check, status: "not-run" }
      const observation = data[check.id]
      const status = !check.expectation ? "observation-only" :
        isDeepStrictEqual(observation, check.expectation.expected) ? "passed" : "failed"
      return { ...check, observation, status }
    }) }
  const fork = { ...identity("swift-fork"), status: "unavailable", reason: "no matching probe", checks: [] }
  return { swift, "swift-fork": fork }
}

export function verify(bundleDir, dir) {
  const context = evidenceContext(bundleDir)
  function read(name) {
    const path = join(dir, name)
    assert(lstatSync(path).isFile(), `not a regular file: ${name}`)
    return readFileSync(path)
  }
  const reports = derive(context, Object.fromEntries(rawNames.map(name => [name, read(name)])))
  for (const [name, report] of Object.entries(reports))
    assert(read(`${name}.json`).equals(Buffer.from(json(report))), `inconsistent native evidence: ${name}`)
  return reports
}

function capture(bundleDir, dir) {
  const live = () => {
    const context = evidenceContext(bundleDir, { live: true })
    for (const [path, digest] of Object.entries(pins))
      assert.equal(sha256(readFileSync(join(root, path))), digest, `unexpected probe input: ${path}`)
    return context
  }
  const initial = live()
  // A sibling path on a case-insensitive volume may actually alias the bundle.
  const bundle = statSync(bundleDir)
  for (let parent = realpathSync(dirname(dir)); ; parent = dirname(parent)) {
    const { dev, ino } = statSync(parent)
    assert(dev !== bundle.dev || ino !== bundle.ino, "keep native evidence outside the bundle")
    if (parent === dirname(parent)) break
  }
  mkdirSync(dir)
  const run = spawnSync(command[0], command.slice(1), { cwd: root, timeout: 30000, stdio: ["ignore", "pipe", "pipe"] })
  if (run.error) throw run.error
  assert.deepEqual(live(), initial, "evidence changed during native capture")
  const raw = { "swift-api.json": run.stdout, "stderr.txt": run.stderr,
    "process.json": Buffer.from(json({ exitCode: run.status, signal: run.signal })) }
  const write = (name, bytes) => writeFileSync(join(dir, name), bytes, { flag: "wx" })
  for (const [name, bytes] of Object.entries(raw)) write(name, bytes)
  for (const [name, report] of Object.entries(derive(initial, raw))) write(`${name}.json`, json(report))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, bundleDir, path, ...extra] = process.argv.slice(2)
    if (!["capture", "verify"].includes(mode) || !bundleDir || !path || extra.length)
      throw Error("usage: swift-native capture BUNDLE NEW_DIR | verify BUNDLE DIR")
    const dir = resolve(path)
    if (mode === "capture") capture(bundleDir, dir)
    const reports = verify(bundleDir, dir)
    const { status, checks } = reports.swift
    console.log(JSON.stringify({ integrity: "verified", swift: status, "swift-fork": reports["swift-fork"].status,
      checks: Object.fromEntries(checks.map(c => [c.id, c.status])) }))
    if (mode === "capture" && status === "error") process.exitCode = 2
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
