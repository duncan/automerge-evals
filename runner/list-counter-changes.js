import { createHash } from "node:crypto"
import { branchRoute } from "./branch-route.js"
import { listCounterCut, listCounterEdit as edit } from "./list-counter-model.js"
import { registerSuite } from "./registers.js"

export function listCounterVectors(seed) {
  const c = n => ({ counter: String(n) }), int = n => ({ int: String(n) }), n = { null: null }, t = { bool: true }, f = { bool: false }
  const at = k => ({ ins: (i, v) => ["insert", [k, i], v], put: (i, v) => ["put", [k, i], v], del: i => ["del", [k, i]], inc: (i, d) => ["inc", [k, i], String(d)],
    base: (...vs) => vs.reduce((h, v, i) => edit(h, "aa", ["insert", [k, i], v]), edit([], "aa", ["put", [k], { list: [] }])) })
  const { ins, put, del, inc, base } = at("a/~")
  // Three assignments at one slot, all at the same counter, ordered by actor.
  const siblings = (h, i, vs) => [...h, ...vs.map((v, j) => edit(h, ["aa", "ab", "ac"][j], put(i, v)).at(-1))]
  const hs = createHash("sha256").update(`list-counters-v1:${seed}`).digest(), by = i => (hs[i] % 64 + 1) * (hs[i] & 128 ? -1 : 1)
  const s = at(`\ufeff/~${hs.toString("hex").slice(0, 8)}`)
  return [
    { id: "counted-once", twin: true, base: siblings(base(t, t, f, n), 0, [c(0), n, c(0)]), left: [], right: [], next: [inc(0, 1), del(2)], late: put(3, t), last: ins(1, f), fresh: [del(1)] },
    { id: "zero-once", twin: true, base: siblings(base(t, n, f), 1, [c(3), int(3), c(3)]), left: [del(0)], right: [], next: [inc(0, 0), put(1, t)], late: del(1), last: put(0, n), fresh: [put(0, int(5))] },
    { id: "hidden-counter", base: base(t, t, f), left: [put(1, c(4)), del(0)], right: [put(1, n)], next: [inc(0, 2), put(1, t)], late: put(1, f), last: ins(2, n), fresh: [inc(0, -7), del(1)], generateFresh: true },
    { id: "partial-late", base: base(n, t), left: [put(0, c(0)), inc(0, 1)], right: [ins(0, f), put(1, c(10))], next: [inc(1, 5)], late: inc(1, 2), last: put(1, c(6)), fresh: [ins(2, n)] },
    { id: "deleted-late", base: base(c(3), t), left: [del(0)], right: [inc(0, 5)], next: [put(0, f)], late: inc(0, 2), last: ins(0, c(1)), fresh: [inc(0, 1)] },
    { id: "replaced-late", base: base(c(3), t), left: [put(0, c(0))], right: [inc(0, 5)], next: [ins(1, n)], late: inc(0, 2), last: put(0, c(0)), fresh: [inc(0, 1)] },
    { id: "emptied-slot", base: siblings(base(f, t), 0, [c(0), n]), left: [], right: [], next: [inc(0, 0), ins(1, f)], late: put(0, n), last: put(0, n), fresh: [ins(1, c(0)), inc(1, 1)] },
    { id: "shifted-sum", base: base(c(7), t), left: [inc(0, 64)], right: [ins(0, n), inc(1, -65)], next: [put(1, c(6))], late: inc(1, -64), last: put(1, int(-58)), fresh: [put(1, c(-58)), ins(2, n)] },
    { id: "plain-lowest", base: siblings(base(t, f, t), 1, [n, c(2), c(2)]), left: [del(0)], right: [], next: [inc(0, 0), put(1, n)], late: inc(1, 3), last: put(0, c(5)), fresh: [inc(0, -5), del(1)] },
    { id: "wide-total", base: base(c(2147483647), f), left: [inc(0, 1)], right: [inc(0, 2147483647)], next: [inc(0, -2147483648)], late: inc(0, -2147483648), last: inc(0, -2147483648), fresh: [inc(0, 1)] },
    { id: "typed-insert", base: base(f), left: [], right: [], next: [ins(0, int(-1)), put(0, c(-1)), inc(0, 1)], late: put(0, t), last: inc(0, 0), fresh: [put(0, int(0))] },
    { id: `seeded-${seed}`, base: s.base(c(by(0)), t), left: [s.inc(0, by(1))], right: [s.ins(0, c(by(2))), s.inc(1, by(3))], next: [s.inc(1, by(4))], late: s.inc(0, by(5)), last: s.inc(1, by(6)), fresh: [s.inc(0, by(7)), s.ins(1, f)] },
  ].map(v => ({ rightActor: "bb00", ...v }))
}

function profile(caps) {
  if (["core@1", "list@1", "counter@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (caps.includes("list-counters@1")) return "list-counters"
}

const combine = (...parts) => ({ suffix: parts.flatMap(p => p.suffix), bytes: parts.flatMap(p => p.bytes) })
const model = { profile, editModel: edit, project: listCounterCut }

function generate(past, actor, requests) {
  const suffix = requests.reduce((h, e) => edit(h, actor, e), past).slice(past.length)
  return { suffix, bytes: suffix.map(tx => tx.bytes) }
}

export function listCounterRoute(peers, v, variant, writer, reader, session) {
  return branchRoute(model, peers, v, writer, reader, session, async (open, base) => {
    await open(writer, "bb", async a => {
      const left = await a.author("left", v.left)
      await open(reader, v.rightActor, async b => {
        const right = await b.author("right", v.right)
        for (const [i, bytes] of right.bytes.entries()) {
          await a.receive(`joined:${i}`, { bytes: [bytes], suffix: [right.suffix[i]] })
        }
        let next
        if (writer === "candidate") {
          next = await a.author("next", v.next, { probe: v.twin })
        } else if (v.twin) {
          // Same actor and cut as the local author, but receive the increment
          // before issuing the follow-up. The follow-up must be a live edit.
          const joined = combine(base, left, right)
          const inc = generate(joined.suffix, "bb", [v.next[0]])
          await open(reader, "bb", async twin => {
            await twin.receive("increment", inc)
            next = combine(inc, await twin.author("follow", v.next.slice(1)))
          }, joined)
          await a.receive("twin", next)
        } else {
          next = generate(combine(base, left, right).suffix, "bb", v.next)
          for (const [i, bytes] of next.bytes.entries()) {
            await a.receive(`predicted:${i}`, { bytes: [bytes], suffix: [next.suffix[i]] })
          }
        }
        const late = await b.author("late", [v.late])
        await b.receive("joined", combine(left, next))
        await a.receive("late", late)
        const last = await b.author("last", [v.last])
        await a.receive("last", last)
        const initial = combine(base, right, late, left, next, last)
        await open(writer, "bc", async c => {
          let fresh
          if (writer !== "candidate" && v.generateFresh) {
            fresh = generate(initial.suffix, "bc", v.fresh)
            await c.receive("predicted", fresh)
          } else fresh = await c.author("fresh", v.fresh)
          await a.receive("return", fresh)
          await b.receive("return", fresh)
        }, initial)
      })
    })
  })
}

export function listCounterChanges(name, adapter, seed) {
  return registerSuite({ suite: "list-counter-changes", vectors: listCounterVectors, profile, route: listCounterRoute,
    variants: ["fork"] }, name, adapter, seed)
}
