import { documentRoute } from "./document-route.js"
import { mapCut, mapEdit } from "./map-model.js"
import { mapVectors } from "./nested-maps.js"
import { registerSuite } from "./registers.js"
import { verifyMapDocument } from "./register-document-witness.js"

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

export function mapDocumentRoute(peers, v, order, writer, reader, session) {
  const cuts = plan(v, order)
  const route = { profile, verify: verifyMapDocument, cuts, peers, v, order, writer, reader, session }
  return documentRoute(route, async open => {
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
  })
}

export function mapDocuments(name, adapter, seed) {
  return registerSuite({ suite: "map-documents", vectors: mapVectors, profile, route: mapDocumentRoute,
    variants: ["forward", "reverse"] }, name, adapter, seed)
}
