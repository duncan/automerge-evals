import { counterVectors } from "./counter-changes.js"
import { counterCut, counterEdit } from "./counter-model.js"
import { documentRoute } from "./document-route.js"
import { verifyCounterDocument } from "./register-document-witness.js"
import { registerSuite } from "./registers.js"

function profile(caps) {
  if (["core@1", "binary@1", "counter@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (["root-counters@1", "root-counter-documents@1"].every(c => caps.includes(c))) return "counter-documents"
}

export function counterDocumentVectors(seed) {
  const put = (key, n) => ["put", [key], { counter: String(n) }]
  const inc = (key, n) => ["inc", [key], String(n)]
  const a = "é", b = "e\u0301"
  const start = counterEdit([], "aa", put(a, 64), 8)
  // One actor can name the same base more times than the actor limit.
  // The final delete is the 63rd successor and the 64th change.
  const repeated = Array.from({ length: 57 }, () => inc("n", 1))
    .reduce((h, e) => counterEdit(h, "aa", e), counterEdit([], "aa", put("n", -57)))
  // Raw bytes follow physical key/ID order, not a topological sort. The
  // first base has successors at both 9 and 10; neither replaces the base.
  return [...counterVectors(seed),
    { id: "interleaved", base: start, rightActor: "0100",
      left: [inc(a, -65), put(b, -1)], right: [put(b, 8192), inc(a, 127)],
      next: inc(a, 1), late: inc(b, -128), last: ["del", [b]], fresh: inc(a, -1) },
    { id: "many-successors", base: repeated, rightActor: "bb00",
      left: [inc("n", 0)], right: [inc("n", -2)], next: inc("n", 2), late: inc("n", -1),
      last: inc("n", 1), fresh: ["del", ["n"]] },
    { id: "no-raw", base: counterEdit([], "aa", ["put", ["n"], { bool: false }]), rightActor: "bb00",
      left: [["del", ["n"]]], right: [], next: put("n", -1), late: ["put", ["other"], { null: null }],
      last: inc("n", 1), fresh: ["del", ["n"]] },
  ]
}

function plan(v, order) {
  const branch = (actor, requests) => requests.reduce((h, e) => counterEdit(h, actor, e), v.base)
  const left = branch("bb", v.left), right = branch(v.rightActor, v.right)
  const [first, second] = order === "forward" ? [left, right] : [right, left]
  const cut = transactions => ({ ...counterCut(transactions), transactions })
  const cuts = { prefix: cut(first) }
  const deliveries = []
  let joined = first
  for (const tx of second.slice(v.base.length)) {
    joined = [...joined, tx]
    const key = `delivery-${deliveries.length}`
    cuts[key] = cut(joined)
    deliveries.push({ key, data: [tx.bytes] })
  }
  cuts.joined = cut(joined)
  const next = counterEdit(joined, "bb", v.next)
  cuts.next = cut(next)
  // This edit predates the join, not the save from which it is applied.
  const late = counterEdit(right, v.rightActor, v.late).slice(right.length)
  const merged = [...next, ...late]
  cuts.merged = cut(merged)
  const last = counterEdit(merged, v.rightActor, v.last)
  cuts.last = cut(last)
  cuts.fresh = cut(counterEdit(last, "bc", v.fresh))
  return { cuts, deliveries }
}

export function counterDocumentRoute(peers, v, order, writer, reader, session) {
  const { cuts, deliveries } = plan(v, order)
  const route = { profile, verify: verifyCounterDocument, cuts, peers, v, order, writer, reader, session }
  return documentRoute(route, async open => {
    await open(writer, "prepare", async ({ mutate, check, save }) => {
      await mutate("create", { actor: "ff" })
      await mutate("apply", { data: cuts.prefix.batch })
      await check("prefix")
      await save("prefix")
    })
    await open(reader, "join", async ({ load, mutate, check, save }) => {
      await load("prefix")
      for (const { key, data } of deliveries) {
        await mutate("apply", { data })
        await check(key)
      }
      await save("joined")
    })
    async function deliver({ mutate, check }, before, key) {
      const data = cuts[key].batch.slice(cuts[before].batch.length)
      if (data.length) await mutate("apply", { data })
      await check(key)
    }
    for (const [key, before, actor] of [["next", "joined", "bb"], ["fresh", "last", "bc"]]) {
      const generated = writer !== "candidate" && (key === "next" || v.generateFresh)
      await open(writer, key, async p => {
        await p.load(before, generated ? "ff" : actor)
        if (generated) await deliver(p, before, key)
        else await p.edit(before, key)
        await p.save(key)
      })
      if (key === "next") {
        await open(reader, "resume", async p => {
          await p.load("next", v.rightActor)
          await deliver(p, "next", "merged")
          await p.edit("merged", "last")
          await p.save("last")
        })
      }
    }
    await open(reader, "return", ({ load }) => load("fresh"))
  })
}

export function counterDocuments(name, adapter, seed) {
  return registerSuite({ suite: "counter-documents", vectors: counterDocumentVectors, profile, route: counterDocumentRoute,
    variants: ["forward", "reverse"] }, name, adapter, seed)
}
