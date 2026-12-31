import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { checkObservation, registerSuite } from "./registers.js"
import { documentProfile } from "./register-documents.js"
import { verifyRegisterDocument } from "./register-document-witness.js"
import { putVectors } from "./put-vectors.js"

function putProfile(caps) {
  const profile = documentProfile(caps)
  if (profile === "core") return profile
  if (profile === "register-documents" && caps.includes("register-repeat-put@1")) return "repeat-put"
}

// Permit any topological order, but require the exact original bytes once
// each. In particular the delayed sibling can precede the resolution.
export function checkPutBatch(cut, batch) {
  const pending = new Map(cut.batch.map((bytes, i) => [bytes, cut.transactions[i]]))
  const seen = new Set()
  compare(cut.batch.length, batch.length, "$/changes/length")
  for (const [i, bytes] of batch.entries()) {
    const tx = pending.get(bytes)
    compare(true, !!tx, `$/changes/${i}`)
    compare(true, tx.deps.every(dep => seen.has(dep)), `$/changes/${i}/deps`)
    seen.add(tx.hash)
    pending.delete(bytes)
  }
}

export async function putRoute(peers, v, carrier, writer, reader, session = withExchangePeer) {
  const result = { id: v.id, carrier, writer, reader, saves: {} }
  const documents = carrier === "document"
  let stage
  async function open(role, label, visit) {
    const at = step => { stage = `${role}:${label}:${step}` }
    at("hello")
    return session(peers[role], async ({ capabilities, call }) => {
      compare(role === "candidate" ? peers.profile : "core", putProfile(capabilities), "$/profile")
      const send = (op, fields) => call({ op, doc: "a", ...fields })
      async function mutate(op, fields) {
        at(op)
        compare(null, await send(op, fields))
      }
      async function check(key) {
        at(key + ":inspect")
        checkObservation(v[key], await send("inspect"))
        at(key + ":changes")
        checkPutBatch(v[key], await send("changes", { since: [] }))
      }
      async function apply(data) {
        if (data.length) await mutate("apply", { data })
      }
      async function start(actor, key) {
        if (key) await mutate("load", { actor, data: result.saves[key] })
        else {
          await mutate("create", { actor })
          await apply(v.before.batch)
        }
        await check(key ?? "before")
      }
      async function edit(previous, next, actions) {
        await mutate("edit", { do: actions })
        at(next + ":delta")
        const delta = await send("changes", { since: v[previous].observation.heads })
        result[next] = delta.length <= 1 && (delta[0]?.length ?? 0) <= 8192 ? delta : null
        compare(v[next].batch.slice(v[previous].batch.length), delta, "$/delta")
        await check(next)
      }
      async function save(key) {
        at(key + ":save")
        const hex = await send("save")
        if (hex.length > 8192) throw Object.assign(Error("document exceeds evidence budget"), { status: "failed" })
        result.saves[key] = hex
        at(key + ":witness")
        verifyRegisterDocument(hex, v[key].transactions)
      }
      at("reset")
      compare(null, await call({ op: "reset" }))
      await visit({ start, apply, check, edit, save })
      at("exit")
    })
  }
  try {
    if (documents) await open(reader, "prepare", async ({ start, save }) => {
      await start("ffff")
      await save("before")
    })
    await open(writer, "select", async ({ start, edit, save }) => {
      await start(v.actor, documents ? "before" : null)
      await edit("before", "after", v.edit)
      if (documents) await save("after")
    })
    await open(reader, "join", async ({ start, apply, check, edit, save }) => {
      await start(v.continueActor, documents ? "after" : null)
      await apply([v.late])
      // Change delivery intentionally places the late sibling FIRST. A
      // delete must be checked against its author's cut, not the local view.
      if (!documents) await apply(result.after)
      await check("joined")
      await edit("joined", "continued", v.continueEdit)
      if (documents) await save("continued")
    })
    await open(writer, "return", async ({ start, apply, check }) => {
      if (documents) return start("ffff", "continued")
      await start("ffff")
      await apply(result.after)
      await check("after")
      await apply([v.late])
      await check("joined")
      await apply(result.continued)
      await check("continued")
    })
    return { ...result, status: "passed" }
  } catch (e) {
    const failed = e instanceof Difference || e.status === "failed" || ["invalid", "unsupported"].includes(e.kind)
    return { ...result, stage, status: failed ? "failed" : "infrastructure-error", error: e.message.slice(0, 512) }
  }
}

export function repeatPut(name, adapter, seed) {
  return registerSuite({ suite: "repeat-put", vectors: putVectors, route: putRoute, profile: putProfile,
    variants: ["changes", "document"] }, name, adapter, seed)
}
