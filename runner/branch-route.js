import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { checkObservation } from "./registers.js"
import { checkPutBatch } from "./repeat-put.js"

// A delivery carries both the model's transactions (for judging) and the
// actual exported bytes (for transfer). The schedule identifies model-generated inputs.
export async function branchRoute({ profile, project, editModel }, peers, v, writer, reader, session = withExchangePeer, schedule) {
  const cut = history => ({ ...project(history), transactions: history })
  const result = { id: v.id, writer, reader }
  const base = { suffix: v.base, bytes: v.base.map(tx => tx.bytes) }
  let stage
  async function open(role, actor, visit, initial = base) {
    const at = step => { stage = role + ":" + (initial === base ? "" : "fresh:") + step }
    at("hello")
    return session(peers[role], async ({ capabilities, call }) => {
      compare(role === "candidate" ? peers.profile : "core", profile(capabilities), "$/profile")
      const send = (op, fields) => call({ op, doc: "a", ...fields })
      let local = initial.suffix
      async function check(label) {
        const expected = cut(local)
        at(label + ":inspect")
        checkObservation(expected, await send("inspect"))
        at(label + ":changes")
        checkPutBatch(expected, await send("changes", { since: [] }))
      }
      async function author(label, edits, { probe = false } = {}) {
        const start = local.length, bytes = []
        for (const [i, edit] of edits.entries()) {
          const before = cut(local)
          local = editModel(local, actor, edit)
          const step = `${label}:${i}`
          at(step + ":edit")
          compare(null, await send("edit", { do: [edit] }))
          at(step + ":delta")
          const delta = await send("changes", { since: before.observation.heads })
          compare(local.slice(before.batch.length).map(tx => tx.bytes), delta, "$/delta")
          bytes.push(...delta)
          try {
            await check(step)
          } catch (error) {
            // A live index can disagree with both the preceding change and
            // the next edit. Preserve the first failure, but on designated
            // pairs also collect the next delta. Never deliver it to a peer.
            if (probe && i === 0 && edits.length === 2 && error instanceof Difference && stage.endsWith(":inspect")) {
              const heads = cut(local).observation.heads
              const expected = editModel(local, actor, edits[1]).slice(local.length).map(tx => tx.bytes)
              result.firstFailure = { stage, error: error.message.slice(0, 512) }
              at(step + ":probe:edit")
              compare(null, await send("edit", { do: [edits[1]] }))
              at(step + ":probe:delta")
              const actual = await send("changes", { since: heads })
              stage = result.firstFailure.stage
              result.probe = { expected, actual: actual.length === 1 && actual[0].length <= 8192 ? actual : null }
            }
            throw error
          }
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
      if (initial.bytes.length) {
        at("import")
        compare(null, await send("apply", { data: initial.bytes }))
      }
      await check("base")
      await visit({ author, receive })
      at("exit")
    })
  }
  try {
    await schedule(open, base)
    return { ...result, status: "passed" }
  } catch (e) {
    const status = e instanceof Difference || e.status === "failed" ? "failed" : "infrastructure-error"
    return { ...result, stage, status, error: e.message.slice(0, 512) }
  }
}
