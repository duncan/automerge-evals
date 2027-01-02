import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { checkObservation } from "./registers.js"
import { checkPutBatch } from "./repeat-put.js"

// Every open gets a new process. A load receives only the actual preceding
// save and the new actor; cuts contain the expected history, not adapter data.
// mutations and checkDelta are those of branch-route.js.
export async function documentRoute({ profile, verify, cuts, peers, v, order, writer, reader, session = withExchangePeer,
  inspect = checkObservation, canonical = bytes => bytes, mutations = edit => [edit],
  checkDelta = (expected, actual) => compare(expected, actual, "$/delta") }, schedule) {
  const result = { id: v.id, order, writer, reader, saves: {} }
  let stage
  async function open(role, label, visit) {
    const at = step => { stage = `${role}:${label}:${step}` }
    at("hello")
    return session(peers[role], async ({ capabilities, call }) => {
      const required = role === "candidate" ? peers.profile : "core"
      compare(required, profile(capabilities), "$/profile")
      const send = (op, fields) => call({ op, doc: "a", ...fields })
      async function mutate(op, fields) {
        at(op)
        compare(null, await send(op, fields))
      }
      async function check(key) {
        at(key + ":inspect")
        inspect(cuts[key], await send("inspect"), required)
        at(key + ":changes")
        checkPutBatch(cuts[key], canonical(await send("changes", { since: [] })))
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
        verify(hex, cuts[key].transactions)
      }
      async function edit(before, key) {
        await mutate("edit", { do: mutations(v[key]) })
        at(key + ":delta")
        const delta = await send("changes", { since: cuts[before].observation.heads })
        result[key] = delta.length <= 1 && (delta[0]?.length ?? 0) <= 8192 ? delta : null
        checkDelta(cuts[key].batch.slice(cuts[before].batch.length), canonical(delta))
        await check(key)
        return delta
      }
      at("reset")
      compare(null, await call({ op: "reset" }))
      await visit({ mutate, load, check, save, edit })
      at("exit")
    })
  }
  try {
    await schedule(open)
    return { ...result, status: "passed" }
  } catch (e) {
    const failed = e instanceof Difference || e.status === "failed" || ["invalid", "unsupported"].includes(e.kind)
    return { ...result, stage, status: failed ? "failed" : "infrastructure-error", error: e.message.slice(0, 512) }
  }
}
