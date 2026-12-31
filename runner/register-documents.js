import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { checkObservation, checkRegisterBatch, registerSuite } from "./registers.js"
import { persistenceVectors } from "./register-vectors.js"
import { verifyRegisterDocument } from "./register-document-witness.js"

export function documentProfile(caps) {
  if (["core@1", "binary@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (["register-root-bool@1", "register-document-root-bool@1"].every(c => caps.includes(c))) return "register-documents"
}

// At each boundary the receiver gets just the previous process's document.
// Every saved file also goes back through its own product in a fresh process.
export async function documentRoute(peers, v, first, writer, reader, session = withExchangePeer) {
  const result = { id: v.id, first, writer, reader, saves: {} }
  let stage
  async function open(role, label, visit) {
    const at = step => { stage = `${role}:${label}:${step}` }
    at("hello")
    return session(peers[role], async ({ capabilities, call }) => {
      compare(role === "candidate" ? peers.profile : "core", documentProfile(capabilities), "$/profile")
      const send = (op, fields = {}) => call({ op, doc: "a", ...fields })
      const mutate = async (op, fields) => {
        at(op)
        compare(null, await send(op, fields))
      }
      async function check(key) {
        at(key + ":inspect")
        checkObservation(v[key], await send("inspect"))
        at(key + ":changes")
        checkRegisterBatch(v[key].batch, await send("changes", { since: [] }))
      }
      async function load(key, actor = "ffff") {
        await mutate("load", { actor, data: result.saves[key] })
        await check(key)
      }
      async function edit(previous, next, actions) {
        await mutate("edit", { do: actions })
        await check(next)
        at(next + ":delta")
        compare(v[next].batch.slice(-1), await send("changes", { since: v[previous].observation.heads }))
      }
      async function save(key) {
        at(key + ":save")
        const hex = await send("save")
        if (hex.length > 8192) throw Object.assign(Error("document exceeds evidence budget"), { status: "failed" })
        result.saves[key] = hex
        at(key + ":witness")
        verifyRegisterDocument(hex, v.transactions.slice(0, v[key].batch.length))
      }
      at("reset")
      compare(null, await call({ op: "reset" }))
      await visit({ mutate, load, check, edit, save })
      at("exit")
    })
  }
  try {
    await open(writer, "initial", async ({ mutate, check, save }) => {
      await mutate("create", { actor: "ffff" })
      for (const key of ["base", first, "joined"]) {
        const other = first === "left" ? "right" : "left"
        const chunk = v[key === "joined" ? other : key].batch.at(-1)
        await mutate("apply", { data: [chunk] })
        await check(key)
      }
      await save("joined")
    })
    await open(reader, "resolve", async ({ load, edit, save }) => {
      await load("joined", v.actor)
      await edit("joined", "resolved", v.resolve)
      await save("resolved")
    })
    await open(writer, "continue", async ({ load, edit, save }) => {
      await load("resolved", v.continueActor)
      await edit("resolved", "continued", v.continueEdit)
      await save("continued")
    })
    await open(reader, "return", ({ load }) => load("continued"))
    for (const [role, key] of [[writer, "joined"], [reader, "resolved"], [writer, "continued"]]) {
      await open(role, "self-" + key, ({ load }) => load(key))
    }
    return { ...result, status: "passed" }
  } catch (e) {
    const failed = e instanceof Difference || e.status === "failed" || ["invalid", "unsupported"].includes(e.kind)
    return { ...result, status: failed ? "failed" : "infrastructure-error", stage, error: e.message.slice(0, 512) }
  }
}

export function registerDocuments(name, adapter, seed) {
  return registerSuite({ suite: "register-documents", vectors: persistenceVectors, route: documentRoute, profile: documentProfile },
    name, adapter, seed)
}
