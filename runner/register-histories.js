import { randomInt } from "node:crypto"
import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { historySchedule } from "./history-schedule.js"
import { modelHistory } from "./history-model.js"
import { verifyRegisterDocument } from "./register-document-witness.js"
import { checkObservation, registerSuite } from "./registers.js"
import { checkPutBatch } from "./repeat-put.js"

function profile(caps) {
  if (["core@1", "changes@1", "binary@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (caps.includes("register-histories@1")) return "histories"
}

// Check the actual export against the entire cut, then require the same
// dependency order constraint for a suffix relative to a known earlier cut.
function checkDelta(before, after, delta) {
  checkPutBatch(after, [...before.batch, ...delta])
}

export async function historyRoute(peers, schedule, variant, writer, reader, session = withExchangePeer) {
  const { actors, seed, steps } = schedule
  const result = { seed, writer, reader, saves: {} }
  const { final } = modelHistory(schedule)
  const key = steps[0].edit[1][0]
  const edit = ["put", [key], { bool: final.observation.state[key]?.bool !== true }]
  const plan = modelHistory(schedule, { at: 0, edit })
  result.continuation = edit
  result.expectedHeads = plan.final.observation.heads
  let stage
  async function open(role, label, visit) {
    const at = step => { stage = `${label}:${role}:${step}` }
    at("hello")
    return session(peers[role], async ({ capabilities, call }) => {
      compare(role === "candidate" ? peers.profile : "core", profile(capabilities), "$/profile")
      async function send(op, fields = {}, step = op) {
        at(step)
        return call({ doc: "a", op, ...fields })
      }
      async function check(cut, before, phase = "") {
        const actual = await send("inspect", {}, phase + "inspect")
        try {
          checkObservation(cut, actual)
        } catch (error) {
          result.inspectedHeads = { expected: cut.observation.heads, actual: actual.heads }
          throw error
        }
        const batch = await send("changes", { since: [] }, phase + "changes")
        checkPutBatch(cut, batch)
        if (before) {
          const delta = await send("changes", { since: before.observation.heads }, phase + "delta")
          checkDelta(before, cut, delta)
        }
        return batch
      }
      async function save(name, cut) {
        const hex = await send("save")
        if (hex.length > 32768) throw Object.assign(Error("document exceeds evidence budget"), { status: "failed" })
        result.saves[name] = hex
        at("witness")
        verifyRegisterDocument(hex, cut.transactions)
      }
      at("reset")
      compare(null, await call({ op: "reset" }))
      await visit({ send, check, save })
      at("exit")
    })
  }
  const live = []
  const exports = []
  async function connect(i) {
    if (i < actors.length) return open(i === 1 ? reader : writer, i, async peer => {
      compare(null, await peer.send("create", { actor: actors[i] }))
      live.push(peer)
      exports.push([])
      await connect(i + 1)
    })
    for (const [index, { at, from, edit }] of steps.entries()) {
      result.step = index
      const { before, after } = plan.steps[index]
      const peer = live[at]
      if (edit) compare(null, await peer.send("edit", { do: [edit] }))
      else {
        // A receiver may know heads the sender has never seen. Subtract
        // its actual change set locally, preserving the sender's order.
        const have = new Set(exports[at])
        const data = exports[from].filter(b => !have.has(b))
        checkDelta(before, after, data)
        if (data.length) compare(null, await peer.send("apply", { data }))
      }
      exports[at] = await peer.check(after, before)
    }
    delete result.step
    for (const peer of live) await peer.check(final)
    await live[0].save("joined", final)
  }
  try {
    await connect(0)
    await open(reader, "resume", async peer => {
      compare(null, await peer.send("load", { actor: actors[0], data: result.saves.joined }))
      await peer.check(final, undefined, "loaded:")
      compare(null, await peer.send("edit", { do: [edit] }))
      await peer.check(plan.final, final, "edited:")
      await peer.save("continued", plan.final)
    })
    await open(writer, "return", async peer => {
      compare(null, await peer.send("load", { actor: actors[0], data: result.saves.continued }))
      await peer.check(plan.final)
    })
    return { ...result, status: "passed" }
  } catch (e) {
    const failed = e instanceof Difference || e.status === "failed" || ["invalid", "unsupported"].includes(e.kind)
    return { ...result, stage, status: failed ? "failed" : "infrastructure-error", error: e.message.slice(0, 512) }
  }
}

export function registerHistories(name, adapter, seed, count = 1) {
  if (!Number.isInteger(count) || count < 1 || count > 100) throw Error("expected 1–100 histories")
  seed ??= randomInt(2 ** 31 - count + 1)
  const vectors = start => Array.from({ length: count }, (_, i) => historySchedule(start + i))
  return registerSuite({ suite: "register-histories", vectors, route: historyRoute, variants: ["mixed"], profile }, name, adapter, seed)
}
