import { createHash } from "node:crypto"
import { canonicalChangeBatch } from "./compressed-change-witness.js"
import { compare, Difference } from "./evaluate.js"
import { withExchangePeer } from "./exchange-peer.js"
import { chunk, Cursor } from "./format.js"
import { listCounterCut, listCounterEdit as edit } from "./list-counter-model.js"
import { checkObservation, registerSuite } from "./registers.js"
import { checkPutBatch } from "./repeat-put.js"

function profile(caps) {
  if (["core@1", "list@1", "counter@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (["list-counters@1", "compressed-list-counter-changes@1"].every(c => caps.includes(c))) return "compressed-changes"
}

// Deterministic raw DEFLATE: a final stored block, deliberately larger than
// the uncompressed body. Reuse the type-1 checksum, not a digest of the block.
function wrap(hex, emptyFirst = false) {
  const c = new Cursor(Buffer.from(hex, "hex"))
  c.take(4)
  const checksum = c.take(4)
  if (c.take(1)[0] !== 1) throw Error("expected a type-1 change")
  const body = c.sized(), n = body.length
  if (!c.done || !n || n > 65535) throw Error("expected a single small change")
  const block = Buffer.alloc(5)
  block[0] = 1
  block.writeUInt16LE(n, 1)
  block.writeUInt16LE(65535 - n, 3)
  // Optionally put a non-final empty stored block before the data block.
  const prefix = emptyFirst ? Buffer.from([0, 0, 0, 255, 255]) : Buffer.alloc(0)
  return chunk(2, Buffer.concat([prefix, block, body]), { checksum }).toString("hex")
}

const c = n => ({ counter: String(n) })
const inc = (key, n) => ["inc", [key, 0], String(n)]
function base(key) {
  const made = edit([], "aa", ["put", [key], { list: [] }])
  return edit(made, "aa", ["insert", [key, 0], c(0)])
}

export function compressedChangeVectors(seed) {
  const label = createHash("sha256").update(`type-2:${seed}`).digest("hex").slice(0, 12)
  const boundary = [255, 256, 257].map(size => {
    const key = "l".repeat(size - 41), h = base(key)
    if (h[0].bytes.length !== size * 2) throw Error("change boundary drift")
    return { id: `size-${size}`, base: h, next: inc(key, -65), last: inc(key, 1), fresh: ["del", [key, 0]] }
  })
  function join(key, count) {
    const h = base(key)
    const puts = Array.from({ length: count }, (_, i) => edit(h, `0${i}`, ["put", [key, 0], c(1)]).at(-1))
    return [...h, ...puts]
  }
  // Six independent increments have the same base. One extra signed LEB
  // byte distinguishes the two live joins; neither increments a conflict.
  const common = base("l")
  const branches = Array.from({ length: 6 }, (_, i) => edit(common, `0${i}`, inc("l", 1)).at(-1))
  const live = [0, 64].map((n, i) => ({ id: `live-${256 + i}`, base: [...common, ...branches],
    next: inc("l", n), last: inc("l", -1), fresh: ["del", ["l", 0]] }))
  const key = `\ufeff/~${label}`
  // A long increment in the imported past as well as in a live delta.
  const received = edit(join("l", 9), "dd", inc("l", 5))
  return [...boundary, ...live,
    { id: "wide-receipt", base: received, next: inc("l", -1), last: ["put", ["l", 0], c(5)], fresh: inc("l", 1) },
    { id: "many-heads", base: join("l", 9), next: inc("l", 0), last: ["put", ["l", 0], c(1)], fresh: inc("l", -1) },
    { id: `seeded-${seed}`, base: join(key, 7), next: inc(key, 2147483647), last: inc(key, -2147483648), fresh: ["del", [key, 0]] },
  ].map(v => {
    const input = v.base.map((tx, i) => i % 2 ? tx.bytes : wrap(tx.bytes))
    // Python zlib level 9, wbits=-15. Z_HUFFMAN_ONLY on the 245-byte body
    // gives dynamic codes; default strategy on 246 bytes uses fixed codes.
    if (v.id === "size-256") input[0] = "856f4a832879ecfd024805c1510d80400c05b0bd254838272840042afa710ee6074324a8a1ad3c49551debcb99abefde3d6f000000000000000000000000000000000000000000000000000000999e9afa01"
    if (v.id === "size-257") input[0] = "856f4a83fbab29c2022363605cc5c8c8c0c0c02a7a9bd184d189298ca980a9fe0663ce30058cf54cf50cf50c00"
    if (v.id === "wide-receipt") input[input.length - 1] = wrap(v.base.at(-1).bytes, true)
    const canonical = canonicalChangeBatch(input)
    if (v.base.some((tx, i) => canonical[i] !== tx.bytes)) throw Error("compressed input drift")
    return { ...v, input }
  })
}

// Compare canonical bytes but transmit the real carriers unchanged. The
// optional writer policy applies to candidate output, never to peer input.
export async function compressedChangeRoute(peers, v, policy, writer, reader, session = withExchangePeer) {
  const result = { id: v.id, policy, writer, reader, exports: {} }
  const next = edit(v.base, "bb", v.next), last = edit(next, "bc", v.last), fresh = edit(last, "bb", v.fresh)
  // An outer peer can die while an inner peer is answering. Stop the nested
  // schedule on the first failure and drain outstanding visits before returning.
  const visits = []
  let stage, stopped
  async function open(role, label, actor, visit) {
    const at = step => {
      if (stopped) throw stopped
      stage = `${role}:${label}:${step}`
    }
    at("hello")
    async function run({ capabilities, call }) {
      at("hello")
      compare(role === "candidate" ? peers.profile : "core", profile(capabilities), "$/profile")
      async function send(op, fields) {
        const reply = await call({ op, doc: "a", ...fields })
        if (stopped) throw stopped
        return reply
      }
      async function batch(key, history, before) {
        at(key)
        const since = before ? listCounterCut(before).observation.heads : []
        const actual = await send("changes", { since })
        const canonical = canonicalChangeBatch(actual)
        if (actual.reduce((n, h) => n + h.length, 0) > 32768) throw Object.assign(Error("batch exceeds evidence budget"), { status: "failed" })
        result.exports[`${label}:${key}`] = actual
        if (before) compare(history.slice(before.length).map(tx => tx.bytes), canonical, "$/delta")
        else checkPutBatch({ ...listCounterCut(history), transactions: history }, canonical)
        if (role === "candidate" && policy === "threshold") {
          compare(canonical.map(hex => hex.length > 512 ? "02" : "01"), actual.map(hex => hex.slice(16, 18)), "$/carrier")
        }
        return actual
      }
      async function check(key, history) {
        at(key + ":inspect")
        checkObservation(listCounterCut(history), await send("inspect"))
        return batch(key + ":changes", history)
      }
      async function receive(key, history, data) {
        at(key + ":apply")
        compare(null, await send("apply", { data }))
        return check(key, history)
      }
      async function author(key, before, history) {
        at(key + ":edit")
        compare(null, await send("edit", { do: [v[key]] }))
        const delta = await batch(key + ":delta", history, before)
        const full = await check(key, history)
        return { delta, full }
      }
      at("reset")
      compare(null, await call({ op: "reset" }))
      at("create")
      compare(null, await send("create", { actor }))
      await visit({ author, receive })
      at("exit")
    }
    try {
      await session(peers[role], peer => {
        const running = run(peer)
        visits.push(running)
        return running
      })
    } catch (error) {
      if (!stopped && error.op === "idle") at("idle")
      stopped ??= error
      throw stopped
    }
  }
  try {
    await open(writer, "start", "bb", async a => {
      const initial = await a.receive("base", v.base, v.input)
      const authored = await a.author("next", v.base, next)
      await open(reader, "join", "bc", async b => {
        await b.receive("base", v.base, initial)
        await b.receive("next", next, authored.delta)
        const reply = await b.author("last", next, last)
        await a.receive("last", last, reply.delta)
        await open(writer, "resume", "bb", async resumed => {
          await resumed.receive("last", last, reply.full)
          const resumedEdit = await resumed.author("fresh", last, fresh)
          await b.receive("fresh", fresh, resumedEdit.delta)
          await a.receive("fresh", fresh, resumedEdit.delta)
        })
      })
    })
    return { ...result, status: "passed" }
  } catch (e) {
    await Promise.allSettled(visits)
    const failed = e instanceof Difference || e.status === "failed" || ["invalid", "unsupported"].includes(e.kind)
    return { ...result, stage, status: failed ? "failed" : "infrastructure-error", error: e.message.slice(0, 512) }
  }
}

export function compressedChanges(name, adapter, seed, policy = "identity") {
  if (!["identity", "threshold"].includes(policy)) throw Error("expected identity or threshold profile")
  return registerSuite({ suite: "compressed-changes", vectors: compressedChangeVectors, profile, route: compressedChangeRoute,
    variants: [policy] }, name, adapter, seed).then(report => ({ ...report, policy }))
}
