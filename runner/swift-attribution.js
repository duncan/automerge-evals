// Strict reference upgrades are evidence, not release decisions.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createCompanionDirectory, evidenceContext, referencePlan } from "./evidence.js"
import { attribution } from "./failure-attribution.js"
import { isMain } from "./is-main.js"
import { root } from "./schema.js"

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
const parse = bytes => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))

// Rebuild the entire index from fixed inputs and recorded process exits.
function derive(context, load) {
  const { index: parent, indexSha256, report } = context
  const runs = []
  const reports = referencePlan(context).map(({ run, check }, i) => {
    const { stdout, status } = load(run, i)
    const reference = parse(stdout)
    const record = { ...run, exitCode: status, sha256: sha256(stdout) }
    check(record, reference)
    runs.push(record)
    return reference
  })
  const pins = new Map(runs.map(({ candidate }) => [candidate, parent.builds[candidate]]))
  const index = { format: "swift-attribution/v1", indexSha256, evalsRevision: parent.evalsRevision,
    id: parent.upgrade.id, runs, attribution: attribution(report, reports, pins) }
  return { index, reports }
}

export function verify(bundle, dir) {
  const context = evidenceContext(bundle, { includeUpgrade: true })
  function read(file) {
    const path = join(dir, file)
    assert(lstatSync(path).isFile(), `not a regular file: ${file}`)
    return readFileSync(path)
  }
  const index = parse(read("index.json"))
  const expected = derive(context, ({ file }, i) => ({ stdout: read(file), status: index.runs[i].exitCode }))
  // Attribution omits undefined fields in JSON (e.g. peerBuild on a scenario).
  assert.deepEqual(index, JSON.parse(JSON.stringify(expected.index)), "inconsistent attribution evidence")
  return { index, reports: expected.reports }
}

function capture(bundle, dir) {
  const live = () => evidenceContext(bundle, { live: true, includeUpgrade: true })
  const initial = live()
  createCompanionDirectory(bundle, dir)
  const write = (file, bytes) => writeFileSync(join(dir, file), bytes, { flag: "wx" })
  const { index } = derive(initial, ({ file, command: [exe, ...args] }) => {
    const result = spawnSync(exe, args, { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] })
    if (result.error) throw result.error
    write(file, result.stdout)
    return result
  })
  assert.deepEqual(live(), initial, "evidence changed during attribution capture")
  write("index.json", JSON.stringify(index, null, 2) + "\n")
}

if (isMain(import.meta)) {
  try {
    const [mode, bundle, dir, ...extra] = process.argv.slice(2)
    if (!["capture", "verify"].includes(mode) || !bundle || !dir || extra.length)
      throw Error("usage: node runner/swift-attribution.js capture BUNDLE NEW_DIR | verify BUNDLE DIR")
    if (mode === "capture") capture(resolve(bundle), resolve(dir))
    const { index } = verify(bundle, dir)
    console.log(JSON.stringify({ integrity: "verified", evalsRevision: index.evalsRevision, id: index.id,
      strictExits: Object.fromEntries(index.runs.map(r => [r.candidate, r.exitCode])), findings: index.attribution.findings.length }))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
