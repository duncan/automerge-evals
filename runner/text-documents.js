import { documentRoute } from "./document-route.js"
import { registerSuite } from "./registers.js"
import { verifyTextDocument } from "./text-document-witness.js"
import { textCut, textEdit } from "./text-model.js"
import { canonicalTextBatch, inspectText, spliceVectors } from "./text-splices.js"

function profile(caps) {
  if (["core@1", "binary@1", "text@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (["root-text-splices@1", "root-text-documents@1"].every(c => caps.includes(c))) return "text-documents"
}

export function textDocumentVectors(seed) {
  const make = text => textEdit([], "aa", ["put", ["t"], { text }])
  const s = (i, n, str) => ["splice", ["t"], i, n, str]
  // Twelve concurrent deletions of the same pair. Each omitted operation
  // belongs to one change, not to whichever row appears first in the file.
  const start = make("abcd")
  const many = [...start, ...Array.from({ length: 12 }, (_, i) =>
    textEdit(start, i.toString(16).padStart(2, "0"), s(1, 2, "")).at(-1))]
  const extra = [
    { id: "bare", base: make(""), left: [], right: [], next: s(0, 0, "a"), late: s(0, 0, "b"),
      last: s(0, 2, ""), fresh: s(0, 0, "c") },
    // The text bytes stay in the column even after their slots turn invisible.
    { id: "column-edge", base: make("💡".repeat(63) + "abc"), left: [s(0, 1, "")], right: [s(66, 0, "x")],
      next: s(65, 1, ""), late: s(1, 0, "y"), last: s(0, 1, "z"), fresh: s(1, 1, "!") },
    { id: "many-deletes", base: many, left: [s(0, 1, "")], right: [s(1, 1, "")], next: s(0, 0, "N"),
      late: s(1, 0, "L"), last: s(0, 2, ""), fresh: s(0, 0, "F") },
    // R arrives under hidden b after reopening. Its ID puts it between
    // b's younger child A and older child c, not immediately after a.
    { id: "tombstone-family", base: make("abc"), left: [s(3, 0, "."), s(2, 0, "A"), s(1, 1, "")], right: [],
      next: s(3, 0, "N"), late: s(2, 0, "R"), last: s(2, 1, ""), fresh: s(2, 0, "F") },
    { id: "tombstone-tail", base: make("abc"), left: [s(1, 2, "")], right: [s(3, 0, "R"), s(3, 1, "")],
      next: s(1, 0, "N"), late: s(3, 0, "L"), last: s(1, 1, ""), fresh: s(2, 0, "F") },
    // Concurrent deletions interleave two actors' successor IDs. The last
    // scalar starts with just one successor and gains another on delivery.
    { id: "shared-crossing", base: make("x".repeat(127)), left: [s(0, 127, "")], right: [s(0, 126, "")],
      next: s(0, 0, "N"), late: s(0, 1, ""), last: s(0, 1, "x"), fresh: s(0, 1, "") },
    // 254 operations at creation, 253 inferred deletes and five more operations.
    { id: "full-history", base: make("x".repeat(252) + "💡"), left: [s(0, 253, "")], right: [],
      next: s(0, 0, "n"), late: s(253, 0, "l"), last: s(0, 2, ""), fresh: s(0, 0, "!") },
  ]
  return [...spliceVectors(seed), ...extra.map(v => ({ ...v, input: v.base.map(tx => tx.bytes) }))]
}

// Model both forks from the same base. Only the first process gets generated
// changes; later processes use real files and the two outstanding live deltas.
function plan(v, { project, editModel }) {
  const a = v.leftActor ?? "bb", b = v.rightActor ?? "bc"
  const cuts = {}, requests = {}
  function cut(key, transactions) {
    cuts[key] = { ...project(transactions), transactions }
    return key
  }
  function author(before, key, actor, request) {
    requests[key] = request
    return cut(key, editModel(cuts[before].transactions, actor, request))
  }
  cut("base", v.base)
  const branch = (side, actor) => v[side].reduce((prev, op, i) => author(prev, side + i, actor, op), "base")
  const left = branch("left", a), right = branch("right", b)
  cut("right", cuts[right].transactions)
  author("right", "late", b, v.late)
  cut("joined", [...cuts.right.transactions, ...cuts[left].transactions.slice(v.base.length)])
  author("joined", "next", a, v.next)
  cut("merged", [...cuts.next.transactions, ...cuts.late.transactions.slice(cuts.right.transactions.length)])
  author("merged", "last", b, v.last)
  author("last", "fresh", a, v.fresh)
  return { a, b, cuts, requests }
}

export function textDocumentRoute(peers, v, order, writer, reader, session) {
  const model = { profile, verify: verifyTextDocument, canonical: canonicalTextBatch, inspect: inspectText,
    project: textCut, editModel: textEdit }
  return textFileExchange(model, peers, v, order, writer, reader, session)
}

// Plain, marked and grouped edits resume actors across the same file handovers.
export function textFileExchange(model, peers, v, order, writer, reader, session) {
  const { a, b, cuts, requests } = plan(v, model)
  const { profile, verify, canonical, inspect, mutations, checkDelta } = model
  const route = { profile, verify, canonical, inspect, mutations, checkDelta,
    cuts, peers, v: { id: v.id, ...requests }, order, writer, reader, session }
  return documentRoute(route, async open => {
    await open(writer, "prepare", async p => {
      await p.mutate("create", { actor: "ff" })
      await p.mutate("apply", { data: v.input })
      await p.check("base")
      await p.save("base")
    })
    const left = []
    let late
    for (const [side, actor] of [["left", a], ["right", b]]) {
      await open(reader, side, async p => {
        await p.load("base", actor)
        let before = "base"
        for (let i = 0; i < v[side].length; i++) {
          const delta = await p.edit(before, side + i)
          if (side === "left") left.push(...delta)
          before = side + i
        }
        if (side === "right") await p.save("right")
      })
    }
    await open(writer, "late", async p => {
      await p.load("right", b)
      late = await p.edit("right", "late")
    })
    await open(writer, "join", async p => {
      await p.load("right")
      if (left.length) await p.mutate("apply", { data: left })
      await p.check("joined")
      await p.save("joined")
    })
    await open(reader, "next", async p => {
      await p.load("joined", a)
      await p.edit("joined", "next")
      await p.save("next")
    })
    await open(writer, "merge", async p => {
      await p.load("next", b)
      if (late.length) await p.mutate("apply", { data: late })
      await p.check("merged")
      await p.edit("merged", "last")
      await p.save("last")
    })
    await open(reader, "fresh", async p => {
      await p.load("last", a)
      await p.edit("last", "fresh")
      await p.save("fresh")
    })
    await open(writer, "return", p => p.load("fresh"))
  })
}

export function textDocuments(name, adapter, seed) {
  return registerSuite({ suite: "text-documents", vectors: textDocumentVectors, profile,
    route: textDocumentRoute, variants: ["right-first"] }, name, adapter, seed)
}
