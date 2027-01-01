import { createHash } from "node:crypto"
import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { mapCut, mapEdit } from "./map-model.js"
import { checkObservation, registerSuite } from "./registers.js"
import { checkPutBatch } from "./repeat-put.js"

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

function cut(history) {
  return { ...mapCut(history), transactions: history }
}

export async function mapRoute(peers, v, variant, writer, reader, session = withExchangePeer) {
  const result = { id: v.id, writer, reader }
  const base = v.base
  let stage
  async function open(role, actor, visit) {
    const at = step => { stage = role + ":" + step }
    at("hello")
    return session(peers[role], async ({ capabilities, call }) => {
      compare(role === "candidate" ? peers.profile : "core", profile(capabilities), "$/profile")
      const send = (op, fields) => call({ op, doc: "a", ...fields })
      let local = base
      async function check(label) {
        const expected = cut(local)
        at(label + ":inspect")
        checkObservation(expected, await send("inspect"))
        at(label + ":changes")
        checkPutBatch(expected, await send("changes", { since: [] }))
      }
      async function author(label, edits) {
        const start = local.length, bytes = []
        for (const [i, edit] of edits.entries()) {
          const before = cut(local)
          local = mapEdit(local, actor, edit)
          const step = `${label}:${i}`
          at(step + ":edit")
          compare(null, await send("edit", { do: [edit] }))
          at(step + ":delta")
          const delta = await send("changes", { since: before.observation.heads })
          compare(local.slice(before.batch.length).map(tx => tx.bytes), delta, "$/delta")
          bytes.push(...delta)
          await check(step)
        }
        result[label] = bytes
        return { suffix: local.slice(start), bytes }
      }
      async function receive(label, { suffix, bytes }) {
        at(label + ":apply")
        if (bytes.length) compare(null, await send("apply", { data: bytes }))
        local = [...local, ...suffix]
        await check(label)
      }
      at("reset")
      compare(null, await call({ op: "reset" }))
      at("create")
      compare(null, await send("create", { actor }))
      if (base.length) {
        at("import")
        compare(null, await send("apply", { data: base.map(tx => tx.bytes) }))
      }
      await check("base")
      await visit({ author, receive })
      at("exit")
    })
  }
  try {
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
    return { ...result, status: "passed" }
  } catch (e) {
    const status = e instanceof Difference || e.status === "failed" ? "failed" : "infrastructure-error"
    return { ...result, stage, status, error: e.message.slice(0, 512) }
  }
}

export function nestedMaps(name, adapter, seed) {
  return registerSuite({ suite: "nested-maps", vectors: mapVectors, profile, route: mapRoute, variants: ["fork"] }, name, adapter, seed)
}
