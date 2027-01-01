import { createHash, randomInt } from "node:crypto"
import { storedChange } from "./change-input.js"
import { canonicalMarks, canonicalSpans, compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { markCut } from "./mark-model.js"
import { markVectors } from "./mark-vectors.js"
import { checkObservation } from "./registers.js"
import { checkPutBatch } from "./repeat-put.js"
import { canonicalTextBatch } from "./text-splices.js"

function profile(caps) {
  if (["core", "text", "marks", "spans", "changes", "conflicts"].every(c => caps.includes(`${c}@1`))) return "core"
  if (caps.includes("root-text-mark-read@1")) return "mark-read"
}

// Reversing the ready queue, not the history: even in reverse a reader
// always gets a change's dependencies before the change itself.
function delivery(history, order) {
  const pending = history.slice(), seen = new Set(), result = []
  if (order === "reverse") pending.reverse()
  while (pending.length) {
    const i = pending.findIndex(tx => tx.deps.every(hash => seen.has(hash)))
    if (i < 0) throw Error("missing input dependency")
    const [tx] = pending.splice(i, 1)
    if (seen.has(tx.hash)) throw Error("duplicate input")
    seen.add(tx.hash)
    result.push(tx)
  }
  return result
}

// Require both reports, including the two empty objects. Range array order
// is immaterial. Check the narrow profile's maximal runs directly; for general
// peers also accept the protocol's split runs and null tombstones.
export function display(expected, actual, narrow) {
  const { marks, spans, ...rest } = actual
  const { marks: ranges, spans: runs, ...observation } = expected
  checkObservation({ observation }, rest)
  const map = (object, f) => Object.fromEntries(Object.entries(object).map(([path, items]) => [path, f(items)]))
  const sorted = items => items.toSorted((a, b) => a.start - b.start || Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
  compare(true, !!marks, "$/marks")
  compare(true, !!spans, "$/spans")
  // Canonicalization may erase a zero-width or null range, but not excuse
  // invalid positions, reversed ranges or reports for the wrong object.
  const [path] = Object.keys(expected.objects)
  const [{ text }] = Object.values(expected.state)
  const length = Array.from(text).length
  for (const [key, items] of Object.entries(marks)) {
    compare(path, key, "$/marks/path")
    for (const { start, end } of items) compare(true, start <= end && end <= length, "$/marks/positions")
  }
  const reported = narrow ? marks : Object.fromEntries(Object.entries(map(marks, canonicalMarks))
    .filter(([, items]) => items.length))
  compare(map(ranges, sorted), map(reported, sorted), "$/marks")
  compare(runs, narrow ? spans : map(spans, canonicalSpans), "$/spans")
}

export async function markReadRoute(adapter, vector, order, required, session = withExchangePeer) {
  const result = { id: vector.id, order }
  let stage = "open", step = 0
  try {
    const sequence = delivery(vector.history, order)
    const heads = await session(adapter, async ({ capabilities, call }) => {
      compare(required, profile(capabilities), "$/profile")
      const send = (op, fields = {}) => {
        stage = op
        return call({ op, doc: "a", ...fields })
      }
      stage = "reset"
      compare(null, await call({ op: "reset" }))
      compare(null, await send("create", { actor: "ffff" }))
      let since = []
      const prefix = []
      for (const tx of sequence) {
        step++
        const bytes = order === "reverse" && step % 2 === 0 ? storedChange(tx.bytes) : tx.bytes
        compare([tx.bytes], canonicalTextBatch([bytes]))
        prefix.push(tx)
        const cut = markCut(prefix)
        compare(null, await send("apply", { data: [bytes] }))
        display(cut.observation, await send("inspect"), required === "mark-read")
        const full = await send("changes", { since: [] })
        checkPutBatch({ batch: cut.batch, transactions: prefix }, canonicalTextBatch(full))
        const delta = await send("changes", { since })
        stage = "delta"
        compare([tx.bytes], canonicalTextBatch(delta), "$/changes")
        since = cut.observation.heads
      }
      compare([], await send("changes", { since }), "$/changes")
      stage = "exit"
      return since
    })
    return { ...result, status: "passed", step, heads }
  } catch (error) {
    const status = error instanceof Difference || error.status === "failed" ? "failed" : "infrastructure-error"
    return { ...result, status, step, stage, error: error.message.slice(0, 512) }
  }
}

// Read only model bytes. A peer cannot change the question by choosing a
// different anchor, and a reference refusal cannot suppress a candidate run.
export async function markRead(name, adapter, seed = randomInt(2 ** 31)) {
  const report = { format: 1, suite: "mark-read", scope: "scheduled-inputs-only", adapter: name,
    version: adapter.version, seed, results: [] }
  try {
    const vectors = markVectors(seed)
    report.evidence = { vectors }
    report.evidenceSha256 = createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex")
    report.capabilities = await withExchangePeer(adapter, peer => peer.capabilities)
    const required = profile(report.capabilities)
    if (!required) return { ...report, status: "unsupported" }
    report.scheduled = vectors.length * 2
    for (const vector of vectors) for (const order of ["forward", "reverse"]) {
      const result = await markReadRoute(adapter, vector, order, required)
      report.results.push(result)
      if (result.status === "infrastructure-error") return { ...report, status: result.status }
    }
    report.passed = report.results.filter(r => r.status === "passed").length
    report.status = report.passed === report.scheduled && report.scheduled > 0 ? "passed" : "failed"
    return report
  } catch (error) {
    return { ...report, status: error.status === "failed" ? "failed" : "infrastructure-error", error: error.message.slice(0, 512) }
  }
}
