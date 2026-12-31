import { createHash, randomInt } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { checkReference, readFixture, stepsHash } from "./fixtures.js"
import { read, root, validateScenario } from "./schema.js"
import { reconstructBatch } from "./read-reconstruction.js"
import { readVectors } from "./read-vectors.js"
import { readCorpus } from "./read-corpus.js"
import { verifyReadVector, judgeReadReply } from "./read-judge.js"
import { readProcess } from "./read-process.js"

const ordinary = "read-root-bool@1", tracing = "trace-root-bool@1"
const routes = { document: "readDocument", batch: "readBatch" }

function pinned(id) {
  const scenario = validateScenario(read(root + `scenarios/binary-ladder/${id}.json`))
  const fixture = readFixture(id)
  if (scenario.id !== id || stepsHash(scenario) !== fixture.stepsHash) throw Error(`scenario digest mismatch: ${id}`)
  const { observation, payload: { document, changes } } = fixture
  // Anchor both reads to the fixture's stored observation and exact individual changes.
  const { trace } = reconstructBatch(changes)
  const common = { id, expected: "valid", observation, trace }
  return [{ ...common, route: "document", data: document }, { ...common, route: "batch", data: changes }]
}

function prepare(seed) {
  // An experimental manifest must not choose its own reference build.
  const reference = read(root + "versions.json").adapters.rust
  checkReference(reference)
  const { version, recipe, vectors: generated } = readCorpus(seed)
  const vectors = [...pinned("atomic-01-empty"), ...pinned("atomic-02-null-bool"), ...readVectors(), ...generated]
  const keys = new Set()
  for (const vector of vectors) {
    const key = vector.id + "/" + vector.route
    if (!Object.hasOwn(routes, vector.route) || keys.has(key)) throw Error("unexpected or duplicate route: " + key)
    keys.add(key)
    verifyReadVector(vector)
  }
  if (!generated.length || generated.some(v => v.expected !== "valid" ||
      !keys.has(v.id + "/" + (v.route === "batch" ? "document" : "batch")))) throw Error("incomplete generated pairs")
  return { referenceRevision: reference.revision, version, seed, recipe, vectors }
}

// One oversized mismatch per exchange must not crowd the rest of the report out
// of memory. This is a reporting limit, applied only after comparing the full reply.
function diagnostic(outcome) {
  const json = JSON.stringify(outcome)
  const bytes = Buffer.byteLength(json)
  if (bytes <= 16384) return outcome
  return { status: outcome.status, error: "oversized diagnostic omitted", diagnosticBytes: bytes,
    diagnosticSha256: createHash("sha256").update(json).digest("hex") }
}

function failure(error) {
  return { status: error.status === "failed" ? "failed" : "infrastructure-error", error: error.message }
}

// A new process may not change its read capabilities between probe and measurement.
function modes(hello) {
  return [ordinary, tracing].filter(name => hello.capabilities.includes(name))
}

export async function readCheckpoint(name, adapter, seed = randomInt(2 ** 31)) {
  const report = { format: 1, suite: "read-checkpoint", scope: "scheduled-inputs-only", adapter: name, version: adapter.version, seed, levels: {}, results: [] }
  try {
    const { hello } = await readProcess(adapter)
    const capabilities = report.capabilities = modes(hello)
    if (!capabilities.includes(ordinary)) {
      if (capabilities.includes(tracing)) return { ...report, status: "failed", error: "trace requires ordinary read" }
      return { ...report, status: "unsupported", levels: { ordinary: { status: "unsupported" }, trace: { status: "unsupported" } } }
    }
    // Resolve every expectation before sending any scored request. The caller can retain
    // the evidence in JSON; neither labels nor the companion route are on the wire.
    const evidence = report.evidence = prepare(seed)
    report.evidenceSha256 = createHash("sha256").update(JSON.stringify(evidence)).digest("hex")
    for (const trace of [false, true]) {
      const mode = trace ? "trace" : "ordinary"
      if (trace && !capabilities.includes(tracing)) {
        report.levels.trace = { status: "unsupported" }
        continue
      }
      const totals = { document: {}, batch: {} }
      for (const vector of evidence.vectors) {
        const { id, route, data } = vector
        let outcome
        try {
          const exchange = await readProcess(adapter, { op: routes[route], data, trace })
          outcome = isDeepStrictEqual(modes(exchange.hello), capabilities)
            ? judgeReadReply(vector, trace, exchange.reply)
            : { status: "failed", error: "read capabilities changed" }
        } catch (error) {
          outcome = failure(error)
        }
        outcome = diagnostic(outcome)
        report.results.push({ id, route, mode, ...outcome })
        const counts = totals[route]
        counts[outcome.status] = (counts[outcome.status] ?? 0) + 1
        if (outcome.status === "infrastructure-error") return { ...report, ...outcome, id, route, mode }
      }
      const passed = Object.values(totals).every(counts => counts.passed && counts["control-confirmed"] && !counts.failed)
      report.levels[mode] = { status: passed ? "passed" : "failed", routes: totals }
    }
    if (report.levels.ordinary.status !== "passed" && report.levels.trace.status === "passed")
      report.levels.trace.status = "blocked-by-ordinary"
    report.status = Object.values(report.levels).some(level => level.status === "failed") ? "failed" : report.levels.ordinary.status
    return report
  } catch (error) {
    return { ...report, ...diagnostic(failure(error)) }
  }
}
