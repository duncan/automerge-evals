import { branchRoute } from "./branch-route.js"
import { listCut, listEdit, listVectors } from "./list-model.js"
import { registerSuite } from "./registers.js"

function profile(caps) {
  if (["core@1", "list@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (caps.includes("root-list-null-bool@1")) return "lists"
}

const model = { profile, project: listCut, editModel: listEdit }

export function listRoute(peers, v, variant, writer, reader, session) {
  return branchRoute(model, peers, v, writer, reader, session, async (open, base) => {
    await open(writer, "bb", async a => {
      const left = await a.author("left", v.left)
      await open(reader, v.rightActor, async b => {
        const right = await b.author("right", v.right)
        // Check intermediate cuts: e.g. delivery can restore a slot whose
        // descendants are already visible at their own shifted indices.
        for (const [i, bytes] of right.bytes.entries()) {
          await a.receive(`joined:${i}`, { bytes: [bytes], suffix: [right.suffix[i]] })
        }
        await b.receive("joined", left)
        const next = await a.author("next", [v.next])
        await b.receive("next", next)
        const last = await b.author("last", [v.last])
        await a.receive("last", last)

        const parts = [base, right, left, next, last]
        const initial = { bytes: parts.flatMap(p => p.bytes), suffix: parts.flatMap(p => p.suffix) }
        await open(writer, "bc", async c => {
          const fresh = await c.author("fresh", [v.fresh])
          await a.receive("return", fresh)
          await b.receive("return", fresh)
        }, initial)
      })
    })
  })
}

export function listChanges(name, adapter, seed) {
  return registerSuite({ suite: "list-changes", vectors: listVectors, profile, route: listRoute, variants: ["fork"] }, name, adapter, seed)
}
