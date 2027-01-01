import { createHash } from "node:crypto"
import { documentRoute } from "./document-route.js"
import { compare } from "./evaluate.js"
import { chunk, DEFLATE, documentBody } from "./format.js"
import { listCounterCut, listCounterEdit as edit } from "./list-counter-model.js"
import { verifyCompressedListCounterDocument as witness } from "./register-document-witness.js"
import { registerSuite } from "./registers.js"

function profile(caps) {
  if (["core@1", "binary@1", "list@1", "counter@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (["list-counters@1", "list-counter-documents@1", "compressed-list-counter-documents@1"].every(c => caps.includes(c))) return "compressed-documents"
}

const c = n => ({ counter: String(n) })
const inc = (n, key = "l") => ["inc", [key, 0], String(n)]
const base = (key = "l") => edit(edit([], "aa", ["put", [key], { list: [] }]), "aa", ["insert", [key, 0], c(0)])

// One final, uncompressed DEFLATE block per flagged span. This makes even
// tiny mixed-column inputs reproducible independently of zlib versions.
function tiny(all) {
  const history = edit(base(), "aa", inc(-1))
  const pack = columns => columns.map(([code, data]) => {
    if (!data || (!all && code !== 1)) return [code, data]
    const n = data.length
    if (!n || n > 255) throw Error("expected a small column")
    return [code | DEFLATE, Buffer.concat([Buffer.from([1, n, 0, 255 - n, 255]), data])]
  })
  const body = documentBody([
    { seq: 1, maxOp: 1 }, { seq: 2, maxOp: 2, deps: [0] }, { seq: 3, maxOp: 3, deps: [1] },
  ], [
    { id: [0, 1], key: "l", action: 2, meta: 0 },
    { id: [0, 2], obj: [0, 1], elem: [null, 0], insert: true, meta: 0x18, value: "00", links: [[0, 3]] },
    { id: [0, 3], obj: [0, 1], elem: [0, 2], action: 5, meta: 0x14, value: "7f" },
  ], { heads: [history.at(-1).hash], editChanges: pack, edit: pack })
  const input = chunk(0, body).toString("hex")
  witness(input, history)
  return { id: all ? "tiny-all" : "tiny-mixed", base: history, input, next: inc(2), last: ["del", ["l", 0]], flags: [[], [], []] }
}

function wide(key, amounts) {
  return [...amounts, 2097152].reduce((h, n) => edit(h, "aa", inc(n, key)), base(key))
}

function fan(concurrent) {
  const h = base(), actors = Array.from({ length: 12 }, (_, i) => i.toString(16).padStart(2, "0"))
  const puts = actors.map(actor => edit(h, actor, ["put", ["l", 0], c(1)]).at(-1))
  // Join in small groups, keeping individual change chunks below 256 bytes.
  // Each increment still names twelve bases. The siblings stay in the list
  // when the conflicted first item is deleted.
  const joined = [...h, ...puts]
  for (let i = 0; i < puts.length; i += 4) {
    const seen = [...h, ...puts.slice(i, i + 4)]
    joined.push(edit(seen, actors[i], ["insert", ["l", 1], { bool: true }]).at(-1))
  }
  function branch(actor, n) {
    let past = joined
    for (let i = 0; i < n; i++) past = edit(past, actor ?? actors[i % 2], inc(1))
    return past.slice(joined.length)
  }
  // Serial increments give one long run of +1 deltas per counter. Concurrent
  // increments at equal clocks alternate deltas of zero and one instead.
  const suffix = concurrent ? [...branch("00", 12), ...branch("01", 12)] : branch(null, 24)
  const links = concurrent ? [0x81, 0x83] : [0x81]
  return { id: concurrent ? "both-links" : "actor-links", base: [...joined, ...suffix],
    next: inc(0), last: ["del", ["l", 0]], flags: [links, links, links] }
}

// Twelve layers of five concurrent increments. Each author names the five
// heads of the previous layer. Both directories need inflation on the same file.
function layers() {
  let past = base()
  for (let i = 0; i < 12; i++) {
    const layer = ["01", "02", "03", "04", "05"].map(actor => edit(past, actor, inc(2147483647)).at(-1))
    past = [...past, ...layer]
  }
  return { id: "both-tables", base: past, next: inc(-1), last: inc(0),
    history: [0x43], flags: [[0x57], [0x57], [0x57]] }
}

export function compressionVectors(seed) {
  const hash = createHash("sha256").update(`column-v1:${seed}`).digest()
  const key = `\ufeff/~${hash.toString("hex")}`
  const varied = Array.from({ length: 50 }, (_, i) => (hash[i % 32] & 1 ? -1 : 1) * (0x40000000 + hash[i % 32] * 256 + i))
  return [tiny(false), tiny(true),
    { id: "threshold", base: wide("l", Array(50).fill(2147483647)), next: inc(0), last: inc(-1),
      flags: [[], [0x57], [0x57]] },
    { id: `seeded-${seed}`, base: edit(wide(key, varied), "aa", inc(1, key)), next: inc(-64, key), last: ["del", [key, 0]],
      flags: [[0x57], [0x57], [0x57]] },
    fan(false), fan(true), layers(),
  ]
}

export function compressionRoute(peers, v, order, writer, reader, session) {
  const next = edit(v.base, "bb", v.next), last = edit(next, "bc", v.last)
  const cut = transactions => ({ ...listCounterCut(transactions), transactions })
  const cuts = { base: cut(v.base), next: cut(next), last: cut(last) }
  const masks = new Map([[v.base, v.flags[0]], [next, v.flags[1]], [last, v.flags[2]]])
  function verify(hex, transactions) {
    const flags = witness(hex, transactions)
    compare({ history: v.history ?? [], operations: masks.get(transactions) }, flags, "$/compressed")
  }
  return documentRoute({ profile, verify, cuts, peers, v, order, writer, reader, session }, async open => {
    await open(writer, "prepare", async p => {
      if (v.input) await p.mutate("load", { actor: "ff", data: v.input })
      else {
        await p.mutate("create", { actor: "ff" })
        await p.mutate("apply", { data: cuts.base.batch })
      }
      await p.check("base")
      await p.save("base")
    })
    await open(reader, "edit", async p => {
      await p.load("base", "bb")
      await p.edit("base", "next")
      await p.save("next")
    })
    await open(writer, "resume", async p => {
      await p.load("next", "bc")
      await p.edit("next", "last")
      await p.save("last")
    })
    await open(reader, "return", p => p.load("last"))
  })
}

export function compressedDocuments(name, adapter, seed) {
  return registerSuite({ suite: "compressed-documents", vectors: compressionVectors, profile, route: compressionRoute,
    variants: ["forward"] }, name, adapter, seed)
}
