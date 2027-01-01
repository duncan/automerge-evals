import { createHash, randomInt } from "node:crypto"
import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { verifyMarkDocument } from "./mark-document-witness.js"
import { markCut, markEdit } from "./mark-model.js"
import { display } from "./mark-read.js"
import { markVectors } from "./mark-vectors.js"
import { checkPutBatch } from "./repeat-put.js"
import { readManifest } from "./schema.js"
import { canonicalTextBatch } from "./text-splices.js"

function profile(caps) {
  if (["core", "text", "marks", "spans", "changes", "conflicts", "binary"].every(c => caps.includes(`${c}@1`))) return "core"
  if (caps.includes("root-text-mark-read@1") && caps.includes("root-text-mark-documents@1")) return "mark-documents"
}

export function markDocumentVectors(seed) {
  const base = text => markEdit([], "aa", ["put", ["t"], { text }])
  const mark = (history, start, end, name, value, expand = "none") =>
    markEdit(history, "aa", ["mark", ["t"], start, end, name, value, expand])
  // Both pairs remain even when there is no visible scalar between them.
  const marked = mark(base("x".repeat(253)), 0, 253, "b", { bool: true }, "both")
  const erased = markEdit(marked, "aa", ["splice", ["t"], 0, 253, ""])
  let repeated = base("ab")
  for (let i = 0; i < 62; i++) {
    repeated = mark(repeated, 0, 1, `m${i}`, { bool: i % 2 === 0 }, i % 3 ? "before" : "after")
  }
  const seen = mark(base("ab"), 0, 2, "b", { bool: true })
  const splice = (i, n, text) => ["splice", ["t"], i, n, text]
  const abc = base("abc")
  const tail = [splice(2, 0, "AB"), splice(1, 1, ""), splice(3, 1, "")].reduce((h, e) => markEdit(h, "bb", e), abc)
  const first = markEdit(abc, "bc", ["mark", ["t"], 0, 1, "p", { bool: true }, "none"])
  const late = markEdit(first, "bc", ["mark", ["t"], 0, 3, "b", { bool: true }, "none"])
  return [
    ...markVectors(seed),
    { id: "only-boundaries", history: mark(base(""), 0, 0, "x", { str: "" }, "both") },
    { id: "hidden-rows", history: mark(erased, 0, 0, "b", { null: null }, "after") },
    { id: "many-pairs", history: repeated },
    // The name column includes the nullable runs on either side. The raw
    // value column includes the single byte of the scalar already in the file.
    ...[248, 249].map(n => ({ id: `name-${n}`, history: mark(base("a"), 0, 1, "a".repeat(n), { bool: false }) })),
    ...[254, 255].map(n => ({ id: `value-${n}`, history: mark(base("a"), 0, 1, "b", { str: "x".repeat(n) }) })),
    // A concurrent end names the deleted c. It still belongs after AB.
    { id: "dead-tail", history: [...tail, ...late.slice(1)] },
    { id: "flags-late", history: [...mark(abc, 0, 2, "b", { bool: true }),
      markEdit(abc, "bc", ["mark", ["t"], 1, 3, "c", { bool: true }, "both"]).at(-1)] },
    // The saved text is empty, but R arrives inside a mark that still exists.
    { id: "late-into-erased", history: [...markEdit(seen, "bb", splice(0, 2, "")),
      markEdit(seen, "bc", splice(1, 0, "R")).at(-1)] },
  ]
}

function cuts({ history }, cut) {
  if (cut === "early") return [history.slice(0, -1), history]
  const [[key, { text }]] = Object.entries(markCut(history).observation.state)
  return [history, markEdit(history, "dd", ["splice", [key], Array.from(text).length, 0, "X"])]
}

// The writer supplies a real standalone file, then exports one further
// change. The reader has no companion changes available when it loads.
export async function markDocumentRoute(peers, vector, cut, writer, session = withExchangePeer) {
  const result = { id: vector.id, cut, writer }
  let stage = "schedule", role = writer
  try {
    const [before, after] = cuts(vector, cut)
    const initial = markCut(before), continued = markCut(after)
    const since = initial.observation.heads
    const expected = [after.at(-1).bytes]
    const run = (name, body) => {
      role = name
      stage = "open"
      return session(peers[name], async ({ capabilities, call }) => {
        const required = name === writer ? "core" : peers.profile
        compare(required, profile(capabilities), "$/profile")
        const send = (op, fields = {}) => {
          stage = op
          return call({ op, doc: "a", ...fields })
        }
        const check = async (model, transactions) => {
          display(model.observation, await send("inspect"), required === "mark-documents")
          checkPutBatch({ batch: model.batch, transactions }, canonicalTextBatch(await send("changes", { since: [] })))
          compare([], await send("changes", { since: model.observation.heads }), "$/changes")
        }
        stage = "reset"
        compare(null, await call({ op: "reset" }))
        await body(send, check)
        stage = "exit"
      })
    }
    await run(writer, async (send, check) => {
      compare(null, await send("create", { actor: "dd" }))
      compare(null, await send("apply", { data: initial.batch }))
      await check(initial, before)
      const file = await send("save")
      if (file.length > 8192) throw Error("expected a small document")
      stage = "witness"
      verifyMarkDocument(file, before)
      result.file = file
      compare(null, await send("apply", { data: expected }))
      await check(continued, after)
      const delta = await send("changes", { since })
      compare(expected, canonicalTextBatch(delta), "$/changes")
      result.delta = delta
    })
    await run("candidate", async (send, check) => {
      compare(null, await send("load", { actor: "ffff", data: result.file }))
      await check(initial, before)
      compare(null, await send("apply", { data: result.delta }))
      await check(continued, after)
      compare(expected, canonicalTextBatch(await send("changes", { since })), "$/changes")
    })
    return { ...result, status: "passed", heads: continued.observation.heads }
  } catch (error) {
    const status = role === "candidate" && (error instanceof Difference || error.status === "failed")
      ? "failed" : "infrastructure-error"
    return { ...result, status, stage: `${role}:${stage}`, error: error.message.slice(0, 512) }
  }
}

export async function markDocuments(name, adapter, seed = randomInt(2 ** 31)) {
  const report = { format: 1, suite: "mark-documents", scope: "scheduled-inputs-only", adapter: name,
    version: adapter.version, seed, results: [] }
  try {
    const { rust, javascript } = readManifest().refs
    const vectors = markDocumentVectors(seed)
    report.evidence = { rust: rust.revision, javascript: javascript.revision, vectors }
    report.evidenceSha256 = createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex")
    report.capabilities = await withExchangePeer(adapter, peer => peer.capabilities)
    const peers = { rust, javascript, candidate: adapter, profile: profile(report.capabilities) }
    if (!peers.profile) return { ...report, status: "unsupported" }
    report.scheduled = vectors.length * 4
    for (const vector of vectors) for (const cut of ["early", "full"]) for (const writer of ["rust", "javascript"]) {
      const result = await markDocumentRoute(peers, vector, cut, writer)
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
