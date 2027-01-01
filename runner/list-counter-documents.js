import { documentRoute } from "./document-route.js"
import { listCounterVectors } from "./list-counter-changes.js"
import { listCounterCut, listCounterEdit as edit } from "./list-counter-model.js"
import { verifyListCounterDocument } from "./register-document-witness.js"
import { registerSuite } from "./registers.js"

function profile(caps) {
  if (["core@1", "binary@1", "list@1", "counter@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (["list-counters@1", "list-counter-documents@1"].every(c => caps.includes(c))) return "list-counter-documents"
}

export function listCounterDocumentVectors(seed) {
  const path = ["a/~", 0], c = n => ({ counter: String(n) })
  const inc = n => ["inc", path, String(n)], insert = n => ["insert", path, c(n)]
  const bare = edit([], "aa", ["put", [path[0]], { list: [] }])
  const repeated = Array.from({ length: 56 }).reduce(h => edit(h, "aa", inc(1)), edit(bare, "aa", insert(-56)))
  const at = i => [path[0], i], t = { bool: true }, n = { null: null }
  const chain = [t, c(10), n].reduce((h, value, i) => edit(h, "aa", ["insert", at(i), value]), bare)
  // The younger sibling belongs before the middle slot's whole subtree,
  // even when the middle slot is empty and a still younger child arrives.
  const sibling = edit(chain, "ad", ["insert", at(1), t]).at(-1)
  const mixed = [...chain, sibling, edit(chain, "ab", ["put", at(1), c(3)]).at(-1),
    edit(chain, "ac", ["put", at(1), t]).at(-1)]
  const histories = [...listCounterVectors(seed),
    { id: "vanished-anchor", base: mixed, rightActor: "bb00",
      left: [["put", at(2), t]], right: [["inc", at(2), "1"]], next: [["put", at(2), c(4)]],
      late: ["insert", at(3), c(7)], last: ["inc", at(2), "1"], fresh: [["inc", at(3), "2"]] },
    { id: "restored", base: [...chain, sibling], rightActor: "bb00",
      left: [["del", at(2)]], right: [["inc", at(2), "5"]], next: [["put", at(2), c(4)]],
      late: ["put", at(2), c(3)], last: ["inc", at(2), "1"], fresh: [["inc", at(3), "2"]] },
    { id: "many-links", base: repeated, rightActor: "bb00", left: [inc(0)], right: [inc(-2)],
      next: [inc(2)], late: inc(-1), last: inc(1), fresh: [["del", path]] },
    { id: "bare", base: bare, rightActor: "bb00", left: [], right: [insert(-65)],
      next: [inc(64)], late: ["del", path], last: insert(63), fresh: [inc(-64)] },
    { id: "siblings", base: edit(bare, "aa", insert(128), 7), rightActor: "0100",
      left: [inc(-65), insert(64)], right: [inc(127), inc(-128), insert(-1)],
      next: [["inc", [path[0], 2], "1"]], late: inc(2), last: inc(0), fresh: [["del", path]] },
  ]
  // A separate cut for each edit, even a no-op. In particular a file
  // intervenes between next and follow in both #1847 histories.
  for (const v of histories) {
    if (!v.next.length || v.next.length > 3 || !v.fresh.length || v.fresh.length > 2) throw Error("unexpected edit count")
  }
  return histories.map(({ next: [next, follow, then], fresh: [fresh, final], ...v }) =>
    ({ ...v, next, ...(follow && { follow }), ...(then && { then }), fresh, ...(final && { final }) }))
}

function plan(v, order) {
  const branch = (actor, ops) => ops.reduce((h, op) => edit(h, actor, op), v.base)
  const left = branch("bb", v.left), right = branch(v.rightActor, v.right)
  const [first, second] = order === "forward" ? [left, right] : [right, left]
  const cut = transactions => ({ ...listCounterCut(transactions), transactions })
  const cuts = { prefix: cut(first) }, deliveries = []
  let history = first
  for (const tx of second.slice(v.base.length)) {
    history = [...history, tx]
    const key = `delivery-${deliveries.length}`
    deliveries.push({ key, data: [tx.bytes] })
    cuts[key] = cut(history)
  }
  cuts.joined = cut(history)
  function author(key, actor) {
    history = edit(history, actor, v[key])
    cuts[key] = cut(history)
  }
  author("next", "bb")
  if (v.follow) author("follow", "bb")
  if (v.then) author("then", "bb")
  cuts.continued = cut(history)
  history = [...history, ...edit(right, v.rightActor, v.late).slice(right.length)]
  cuts.merged = cut(history)
  author("last", v.rightActor)
  author("fresh", "bc")
  if (v.final) author("final", "bc")
  cuts.finished = cut(history)
  return { cuts, deliveries }
}

export function listCounterDocumentRoute(peers, v, order, writer, reader, session) {
  const { cuts, deliveries } = plan(v, order)
  const route = { profile, verify: verifyListCounterDocument, cuts, peers, v, order, writer, reader, session }
  return documentRoute(route, async open => {
    await open(writer, "prepare", async p => {
      await p.mutate("create", { actor: "ff" })
      await p.mutate("apply", { data: cuts.prefix.batch })
      await p.check("prefix")
      await p.save("prefix")
    })
    await open(reader, "join", async p => {
      await p.load("prefix")
      for (const { key, data } of deliveries) {
        await p.mutate("apply", { data })
        await p.check(key)
      }
      await p.save("joined")
    })
    async function deliver(p, before, key) {
      const data = cuts[key].batch.slice(cuts[before].batch.length)
      if (data.length) await p.mutate("apply", { data })
      await p.check(key)
    }
    await open(writer, "next", async p => {
      await p.load("joined", "bb")
      if (writer === "candidate") await p.edit("joined", "next")
      else await deliver(p, "joined", "next")
      await p.save("next")
    })
    await open(reader, "continue", async p => {
      await p.load("next", "bb")
      if (v.follow) await p.edit("next", "follow")
      if (v.then) await p.edit("follow", "then")
      await p.save("continued")
    })
    await open(writer, "resume", async p => {
      await p.load("continued", v.rightActor)
      await deliver(p, "continued", "merged")
      await p.edit("merged", "last")
      await p.save("last")
    })
    await open(reader, "fresh", async p => {
      await p.load("last", "bc")
      if (reader !== "candidate" && v.generateFresh) await deliver(p, "last", "fresh")
      else await p.edit("last", "fresh")
      if (v.final) await p.edit("fresh", "final")
      await p.save("finished")
    })
    await open(writer, "return", p => p.load("finished"))
  })
}

export function listCounterDocuments(name, adapter, seed) {
  return registerSuite({ suite: "list-counter-documents", vectors: listCounterDocumentVectors, profile,
    route: listCounterDocumentRoute, variants: ["forward", "reverse"] }, name, adapter, seed)
}
