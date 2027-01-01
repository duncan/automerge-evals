import { documentRoute } from "./document-route.js"
import { listCut, listEdit, listVectors } from "./list-model.js"
import { verifyListDocument } from "./register-document-witness.js"
import { registerSuite } from "./registers.js"

function profile(caps) {
  if (["core@1", "binary@1", "list@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (["root-list-null-bool@1", "root-list-documents@1"].every(c => caps.includes(c))) return "list-documents"
}

export function listDocumentVectors(seed) {
  const key = "a/~", path = [key, 0]
  const insert = value => ["insert", path, value], put = value => ["put", path, value], del = ["del", path]
  const t = { bool: true }, f = { bool: false }, n = { null: null }
  const bare = listEdit([], "aa", ["put", [key], { list: [] }])
  const gap = listEdit(bare, "aa", insert(n), 7)
  const ins = (index, value) => ["insert", [key, index], value]
  // The same empty projection can mean either no slot or an invisible slot.
  return [...listVectors(seed),
    { id: "empty-again", base: listEdit(bare, "aa", insert(t)), rightActor: "bb00",
      left: [del], right: [put(f)], next: put(f), last: del, fresh: insert(n) },
    { id: "bare-list", base: bare, rightActor: "bb00",
      left: [], right: [insert(f)], next: del, last: insert(n), fresh: put(t) },
    // The original insertion has successors 9@bb and 10@0100, in that
    // order. Siblings 8@bb and 8@0100 compare by bytes, not actor length.
    { id: "numeric-order", base: gap, rightActor: "0100",
      left: [ins(1, f), put(t)], right: [ins(1, t), ins(2, n), put(f)],
      next: put(f), last: put(t), fresh: ins(1, f) },
  ]
}

function plan(v, order) {
  const branch = (actor, edits) => edits.reduce((h, e) => listEdit(h, actor, e), v.base).slice(v.base.length)
  const left = branch("bb", v.left), right = branch(v.rightActor, v.right)
  const [first, second] = order === "forward" ? [left, right] : [right, left]
  const cut = transactions => ({ ...listCut(transactions), transactions })
  const prefix = [...v.base, ...first]
  const cuts = { prefix: cut(prefix) }
  const deliveries = []
  // A late assignment can restore a slot after its descendants are visible.
  // Check each intermediate position, not just the final join.
  const joined = [...prefix]
  for (const tx of second) {
    joined.push(tx)
    const key = joined.length === prefix.length + second.length ? "joined" : `delivery-${deliveries.length}`
    cuts[key] = cut(joined.slice())
    deliveries.push({ key, data: [tx.bytes] })
  }
  cuts.joined ??= cuts.prefix
  const next = listEdit(joined, "bb", v.next)
  const last = listEdit(next, v.rightActor, v.last)
  cuts.next = cut(next)
  cuts.last = cut(last)
  cuts.fresh = cut(listEdit(last, "bc", v.fresh))
  return { cuts, deliveries }
}

export function listDocumentRoute(peers, v, order, writer, reader, session) {
  const { cuts, deliveries } = plan(v, order)
  const route = { profile, verify: verifyListDocument, cuts, peers, v, order, writer, reader, session }
  return documentRoute(route, async open => {
    await open(reader, "prepare", async ({ mutate, check, save }) => {
      await mutate("create", { actor: "ff" })
      await mutate("apply", { data: cuts.prefix.batch })
      await check("prefix")
      await save("prefix")
    })
    await open(writer, "join", async ({ load, mutate, check, save }) => {
      await load("prefix")
      for (const { key, data } of deliveries) {
        await mutate("apply", { data })
        await check(key)
      }
      if (!deliveries.length) await check("joined")
      await save("joined")
    })
    for (const [role, actor, before, key] of [
      [reader, "bb", "joined", "next"], [writer, v.rightActor, "next", "last"], [reader, "bc", "last", "fresh"],
    ]) {
      await open(role, key, async ({ load, edit, save }) => {
        await load(before, actor)
        await edit(before, key)
        await save(key)
      })
    }
    await open(writer, "return", ({ load }) => load("fresh"))
  })
}

export function listDocuments(name, adapter, seed) {
  return registerSuite({ suite: "list-documents", vectors: listDocumentVectors, profile, route: listDocumentRoute,
    variants: ["forward", "reverse"] }, name, adapter, seed)
}
