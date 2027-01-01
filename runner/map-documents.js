import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { mapCut, mapEdit } from "./map-model.js"
import { mapVectors } from "./nested-maps.js"
import { checkObservation, registerSuite } from "./registers.js"
import { verifyMapDocument } from "./register-document-witness.js"
import { checkPutBatch } from "./repeat-put.js"

function profile(caps) {
  if (["core@1", "binary@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (["nested-maps@1", "nested-map-documents@1"].every(c => caps.includes(c))) return "map-documents"
}

// Resolve each branch against the common base. Delayed child edits retain
// their original object even if it is already losing at the receiver.
function plan(v, order) {
  const branch = (actor, edits) => edits.reduce((h, e) => mapEdit(h, actor, e), v.base).slice(v.base.length)
  const left = branch("bb", v.left), right = branch("bb00", v.right)
  const [first, second] = order === "forward" ? [left, right] : [right, left]
  const prefix = [...v.base, ...first, ...second.slice(0, v.staged ? 1 : 0)]
  const joined = [...v.base, ...first, ...second]
  const next = mapEdit(joined, "bb", v.next)
  const last = mapEdit(next, "bb00", v.last)
  const cut = transactions => ({ ...mapCut(transactions), transactions })
  return { prefix: cut(prefix), joined: cut(joined), next: cut(next), last: cut(last) }
}

export async function mapDocumentRoute(peers, v, order, writer, reader, session = withExchangePeer) {
  const result = { id: v.id, order, writer, reader, saves: {} }
  const cuts = plan(v, order)
  let stage
  async function open(role, label, visit) {
    const at = step => { stage = `${role}:${label}:${step}` }
    at("hello")
    return session(peers[role], async ({ capabilities, call }) => {
      compare(role === "candidate" ? peers.profile : "core", profile(capabilities), "$/profile")
      const send = (op, fields) => call({ op, doc: "a", ...fields })
      async function mutate(op, fields) {
        at(op)
        compare(null, await send(op, fields))
      }
      async function check(key) {
        at(key + ":inspect")
        checkObservation(cuts[key], await send("inspect"))
        at(key + ":changes")
        checkPutBatch(cuts[key], await send("changes", { since: [] }))
      }
      async function load(key, actor = "ff") {
        await mutate("load", { actor, data: result.saves[key] })
        await check(key)
      }
      async function save(key) {
        at(key + ":save")
        const hex = await send("save")
        if (hex.length > 8192) throw Object.assign(Error("document exceeds evidence budget"), { status: "failed" })
        result.saves[key] = hex
        at(key + ":witness")
        verifyMapDocument(hex, cuts[key].transactions)
      }
      async function edit(before, key) {
        await mutate("edit", { do: [v[key]] })
        at(key + ":delta")
        const delta = await send("changes", { since: cuts[before].observation.heads })
        result[key] = delta.length <= 1 && (delta[0]?.length ?? 0) <= 8192 ? delta : null
        compare(cuts[key].batch.slice(cuts[before].batch.length), delta, "$/delta")
        await check(key)
      }
      at("reset")
      compare(null, await call({ op: "reset" }))
      await visit({ mutate, load, check, save, edit })
      at("exit")
    })
  }
  try {
    await open(reader, "prepare", async ({ mutate, check, save }) => {
      await mutate("create", { actor: "ff" })
      await mutate("apply", { data: cuts.prefix.batch })
      await check("prefix")
      await save("prefix")
    })
    await open(writer, "join", async ({ load, mutate, check, save }) => {
      await load("prefix")
      const data = cuts.joined.batch.slice(cuts.prefix.batch.length)
      if (data.length) await mutate("apply", { data })
      await check("joined")
      await save("joined")
    })
    await open(reader, "resume", async ({ load, edit, save }) => {
      await load("joined", "bb")
      await edit("joined", "next")
      await save("next")
    })
    await open(writer, "continue", async ({ load, edit, save }) => {
      await load("next", "bb00")
      await edit("next", "last")
      await save("last")
    })
    await open(reader, "return", ({ load }) => load("last"))
    return { ...result, status: "passed" }
  } catch (e) {
    const failed = e instanceof Difference || e.status === "failed" || ["invalid", "unsupported"].includes(e.kind)
    return { ...result, stage, status: failed ? "failed" : "infrastructure-error", error: e.message.slice(0, 512) }
  }
}

export function mapDocuments(name, adapter, seed) {
  return registerSuite({ suite: "map-documents", vectors: mapVectors, profile, route: mapDocumentRoute,
    variants: ["forward", "reverse"] }, name, adapter, seed)
}
