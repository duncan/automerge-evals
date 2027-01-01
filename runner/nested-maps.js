import { createHash } from "node:crypto"
import { branchRoute } from "./branch-route.js"
import { mapCut, mapEdit } from "./map-model.js"
import { registerSuite } from "./registers.js"

function profile(caps) {
  if (["core@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (caps.includes("nested-maps@1")) return "maps"
}

// Edit paths are resolved in each author's view. The join itself combines
// stored operations, never a replay of those paths against the other branch.
export function mapVectors(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) throw RangeError("expected a 31-bit seed")
  const label = createHash("sha256").update(`maps-v1:${seed}`).digest("hex").slice(0, 8)
  const empty = { map: {} }, t = { bool: true }, f = { bool: false }, n = { null: null }
  const root = ["a/~"]
  const put = (v, path = root) => ["put", path, v]
  const child = (v, k = "b~/") => put(v, [...root, k])
  const make = put(empty), remove = ["del", root], drop = ["del", [...root, "b~/"]]
  const base = [make, child(n)]
  const other = v => put(v, ["other", "b~/"])
  return [
    ["two-parents", [make, put(empty, ["other"])], [child(f)], [other(t)], child(t), other(f)],
    ["both-levels", [make], [child(f)], [child(t)], child(t), child(n)],
    ["repeat-child", base, [child(n)], [child(t)], child(t), child(f)],
    ["shared", base, [child(f)], [child(t)], child(t), child(f)],
    ["equal-children", base, [child(t)], [child(t)], drop, child(n)],
    ["late-loser", [], [make, child(f), child(t)], [make, child(n)], child(f), remove],
    ["revealed", [], [make, child(f)], [make, remove], child(t), child(n)],
    ["hidden-conflict", [make], [child(t, "other")], [child(f, "other")], child(t, "other"), remove],
    ["concurrent-maps", [], [make, child(f)], [make, child(t)], child(n), make],
    ["equal-maps", [], [make, child(t)], [make, child(t)], child(f), remove],
    ["replaced", base, [make, child(f)], [child(t)], child(t), drop],
    ["deleted", base, [remove], [child(t)], make, child(f)],
    ["recreated", base, [remove, make], [child(t)], child(n), child(t)],
    ["scalar-wins", [], [make, child(t)], [put(f)], put(f), make],
    ["map-wins", [], [put(n)], [make, child(t)], child(f), put(t)],
    ["distinct-keys", [make], [child(f, "é")], [child(t, "e\u0301")], child(n, "é"), child(f, "e\u0301")],
    [`seeded-${seed}`, [make], [child(t, label)], [child(f, label)], child(n, label), child(t, label)],
  ].map(([id, initial, left, right, next, last]) => {
    // Two independent root creations let both branches edit the winning
    // map while its sibling remains materialized in the parent conflict.
    const base = initial.reduce((h, edit) => mapEdit(h, "aa", edit), [])
    if (id === "both-levels") base.push(...mapEdit(mapEdit([], "01", make), "01", child(n)))
    if (id === "hidden-conflict") {
      // Two concurrent writes under the original map before the higher
      // actor's concurrent root map hides it. Only the winning child value
      // should appear in the losing parent's materialized contents.
      const original = base.slice()
      for (const [actor, value] of [["02", f], ["03", t]]) {
        base.push(...mapEdit(original, actor, child(value)).slice(original.length))
      }
      base.push(...mapEdit([], "cc", make))
    }
    const staged = id === "late-loser" || id === "revealed"
    return { id, base, left, right, next, last, staged }
  })
}

const model = { profile, project: mapCut, editModel: mapEdit }

export function mapRoute(peers, v, variant, writer, reader, session) {
  return branchRoute(model, peers, v, writer, reader, session, async open => {
    await open(writer, "bb", async a => {
      const left = await a.author("left", v.left)
      await open(reader, "bb00", async b => {
        const right = await b.author("right", v.right)
        async function join(peer, branch) {
          if (!v.staged) return peer.receive("joined", branch)
          for (const [i, bytes] of branch.bytes.entries()) {
            await peer.receive(`joined:${i}`, { bytes: [bytes], suffix: [branch.suffix[i]] })
          }
        }
        await join(a, right)
        await join(b, left)
        await b.receive("next", await a.author("next", [v.next]))
        await a.receive("last", await b.author("last", [v.last]))
      })
    })
  })
}

export function nestedMaps(name, adapter, seed) {
  return registerSuite({ suite: "nested-maps", vectors: mapVectors, profile, route: mapRoute, variants: ["fork"] }, name, adapter, seed)
}
