import { createHash } from "node:crypto"
import { counterEdit as edit, counterCut } from "./counter-model.js"
import { branchRoute } from "./branch-route.js"
import { registerSuite } from "./registers.js"

export function counterVectors(seed) {
  const h = createHash("sha256").update(`counters-v1:${seed}`).digest()
  const key = `\ufeffk/~${h.toString("hex").slice(0, 8)}`, by = i => String((h[i] % 64 + 1) * (h[i] & 128 ? -1 : 1))
  const c = n => ({ counter: String(n) }), N = { null: null }, T = { bool: true }, F = { bool: false }
  const P = (v, k = "n") => ["put", [k], v], I = (n, k = "n") => ["inc", [k], String(n)], D = ["del", ["n"]]
  const one = (v, k = "n") => edit([], "aa", P(v, k))
  const int = n => ({ int: String(n) })
  const root = one(N, "base")
  const siblings = ["aa", "ab", "ac"].map((a, i) => edit(root, a, P([c(0), N, c(0)][i])).at(-1))
  return [
    { id: "sum-reset", base: one(c(7)), left: [I(64)], right: [I(-65)], next: P(c(6)), late: I(-64), last: P(c(7)), fresh: I(63) },
    { id: "shared-three", base: [...root, ...siblings], left: [I(1)], right: [I(10)], next: I(-4), late: I(20), last: P(c(27)), fresh: I(2) },
    { id: "partial-counters", base: root, left: [P(c(0)), I(1)], right: [P(c(10))], next: I(5), late: I(2), last: P(c(6)), fresh: D },
    { id: "null-over-counter", base: root, left: [P(c(4))], right: [P(N)], next: I(2), late: P(F), last: P(F, "base"), fresh: I(-7), generateFresh: true },
    { id: "overwritten", base: one(c(3)), left: [P(c(0))], right: [I(5)], next: D, late: I(2), last: P(c(1)), fresh: I(1) },
    { id: "revealed", base: root, left: [P(c(1)), I(64)], right: [P(T), D], next: I(-5), late: P(N), last: P(N), fresh: P(c(0)) },
    // Zero can remove the plain winner while a repeat put on the other
    // branch removes just the counter. Neither survives the join.
    { id: "vanishing", base: [...root, ...siblings.slice(0, 2)], left: [], right: [], next: I(0), late: P(N), last: P(c(3)), fresh: I(0) },
    // A later assignment with a shorter actor ID outranks the integer.
    // The two 3s must not coalesce. The increment names the integer first.
    { id: "mixed-zero", base: root, left: [P(T), P(c(3))], right: [P(int(3))], next: I(0), late: P(int(4)), last: P(c(3)), fresh: I(1) },
    { id: "typed", base: one(c(2)), left: [I(1)], right: [I(0)], next: P(int(3)), late: I(5), last: P(c(3)), fresh: I(-3) },
    { id: "delete-both", base: edit([], "aa", P(N, "base"), 8), left: [P(T), P(c(1))], right: [P(c(2))], next: D, late: I(1), last: P(c(4)), fresh: I(1) },
    { id: "wide", base: one(c(-2147483648)), left: [I(-2147483648)], right: [I(-1)], next: I(2147483647), late: I(2147483647), last: I(2147483647), fresh: I(2147483647) },
    { id: `seeded-${seed}`, base: one(c(by(0)), key), left: [I(by(1), key), I(by(2), key)], right: [I(by(3), key)], next: I(by(4), key), late: I(by(5), key), last: I(by(6), key), fresh: I(by(7), key) },
  ].map(v => ({ rightActor: "bb00", ...v }))
}

function profile(caps) {
  if (["core@1", "counter@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (caps.includes("root-counters@1")) return "counters"
}

const model = { profile, project: counterCut, editModel: edit }
const combine = (...parts) => ({ suffix: parts.flatMap(p => p.suffix), bytes: parts.flatMap(p => p.bytes) })

function predicted(past, actor, mutation) {
  const suffix = edit(past, actor, mutation).slice(past.length)
  return { suffix, bytes: suffix.map(tx => tx.bytes) }
}

export function counterRoute(peers, v, variant, writer, reader, session) {
  return branchRoute(model, peers, v, writer, reader, session, async (open, base) => {
    await open(writer, "bb", async a => {
      const left = await a.author("left", v.left)
      await open(reader, v.rightActor, async b => {
        const right = await b.author("right", v.right)
        for (const [i, bytes] of right.bytes.entries()) {
          await a.receive(`joined:${i}`, { bytes: [bytes], suffix: [right.suffix[i]] })
        }
        // Test authorship and receipt independently. In the receiver route,
        // generate this edit; a reference API may not be able to make it.
        let next
        if (writer === "candidate") {
          next = await a.author("next", [v.next])
        } else {
          const past = combine(base, left, right).suffix
          next = predicted(past, "bb", v.next)
          await a.receive("predicted", next)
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
            // B must receive an increment that reveals a hidden counter,
            // even if neither product can author such an edit locally.
            fresh = predicted(initial.suffix, "bc", v.fresh)
            await c.receive("predicted", fresh)
          } else {
            fresh = await c.author("fresh", [v.fresh])
          }
          await a.receive("return", fresh)
          await b.receive("return", fresh)
        }, initial)
      })
    })
  })
}

export function counterChanges(name, adapter, seed) {
  return registerSuite({ suite: "counter-changes", vectors: counterVectors, profile, route: counterRoute, variants: ["fork"] }, name, adapter, seed)
}
