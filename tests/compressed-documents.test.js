import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync } from "node:zlib"
import { compressedDocuments, compressionRoute, compressionVectors } from "../runner/compressed-documents.js"
import { chunk, compressedChange, Cursor, DEFLATE, documentBody, inspectFile, sleb } from "../runner/format.js"
import { listCounterCut, listCounterEdit } from "../runner/list-counter-model.js"
import { verifyCompressedListCounterDocument } from "../runner/register-document-witness.js"

const vectors = compressionVectors(42)
const find = id => vectors.find(v => v.id === id)
const core = ["core@1", "binary@1", "list@1", "counter@1", "changes@1", "conflicts@1"]
const narrow = ["list-counters@1", "list-counter-documents@1", "compressed-list-counter-documents@1"]
const files = ["base", "next", "last"], labels = ["prepare", "edit", "resume", "return"]
const writers = ["candidate", "rust"]
const id = tx => `${tx.start}@${tx.actor}`
const bytes = tx => tx.bytes
const sha256 = hex => createHash("sha256").update(hex, "hex").digest("hex")

// The three histories of a route, derived here rather than taken from it.
const cache = new Map()
function cuts(v) {
  if (!cache.has(v)) {
    const next = listCounterEdit(v.base, "bb", v.next)
    cache.set(v, [v.base, next, listCounterEdit(next, "bc", v.last)])
  }
  return cache.get(v)
}

// The products compress a document column from 256 bytes, whatever that saves.
// A packer returns what to store compressed, or nothing to keep a column plain.
const from = size => (table, spec, data) => data.length >= size ? deflateRawSync(data) : undefined
const plain = () => undefined
const stored = data => Buffer.concat([Buffer.from([1, data.length, 0, 255 - data.length, 255]), data])

// A synthetic save of a history with one item that has every put, increment and
// delete, and any plain insertions beside it. Not adapter evidence by itself,
// but see the digests below.
function document(history, { pack = from(256), change = rows => rows } = {}) {
  const { heads } = listCounterCut(history).observation
  const actors = [...new Set(history.map(t => t.actor))].sort()
  const order = (a, b) => a.start - b.start || actors.indexOf(a.actor) - actors.indexOf(b.actor)
  // Concurrent branches alternate in a product's file, however they arrived.
  history = history.toSorted(order)
  const index = h => history.findIndex(t => t.hash === h)
  const ref = t => [actors.indexOf(t.actor), t.start]
  const subtree = elem => history.filter(t => t.action === "insert" && t.elem === elem).sort(order).reverse().flatMap(t =>
    [t, ...history.filter(s => s.elem === id(t) && ["put", "inc"].includes(s.action)).sort(order), ...subtree(id(t))])
  const list = history[0]
  const rows = [list, ...subtree("_head")].map(t => ({ ...t, links: history.filter(s => s.pred.includes(id(t))).sort(order) }))
  const ops = change(rows).map(t => {
    const create = t.action === "makeList", number = t.delta ?? t.value?.counter, raw = number === undefined ? Buffer.alloc(0) : sleb(number)
    return {
      ...(create ? { key: t.key } : { obj: ref(list), elem: t.elem === "_head" ? [null, 0] : ref(history.find(s => id(s) === t.elem)) }),
      id: ref(t), insert: t.action === "insert", action: create ? 2 : t.action === "inc" ? 5 : 1, links: t.links.map(ref),
      value: raw.toString("hex"), meta: raw.length ? raw.length * 16 + (t.delta ? 4 : 8) : t.value?.bool ? 2 : 0,
    }
  })
  const changes = history.map(t => ({ actor: actors.indexOf(t.actor), seq: t.seq, maxOp: t.start, deps: t.deps.map(index) }))
  const columns = table => all => all.map(([spec, data]) => {
    const packed = data && pack(table, spec, data)
    return packed ? [spec | DEFLATE, packed] : [spec, data]
  })
  return chunk(0, documentBody(changes, ops, { actors, heads, index: heads.map(index),
    editChanges: columns("history"), edit: columns("operations") })).toString("hex")
}

// Every column of a file with its expanded size.
function sizes(history) {
  const all = []
  document(history, { pack: (table, spec, data) => void all.push({ table, spec, size: data.length }) })
  return all
}

// Each item as its live values, winner last, or as the value itself without a
// conflict. A number is a counter.
function items({ state, conflicts }) {
  const [[key, { list }]] = Object.entries(state), brief = x => x.counter === undefined ? x.bool : Number(x.counter)
  const at = i => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}/${i}`
  assert.ok(Object.keys(conflicts).every(path => list.some((_, i) => at(i) === path)))
  return list.map((value, i) => conflicts[at(i)] ? Object.values(conflicts[at(i)]).map(brief) : brief(value))
}

// Only the newest file crosses a process boundary. Faults replace a reply.
async function run(v, writer, { inject = () => {}, offers = () => {}, profile = "compressed-documents" } = {}) {
  const reader = writer === "rust" ? "candidate" : "rust"
  const processes = [], saved = []
  let active = false, carried
  async function session(role, visit) {
    assert.equal(active, false, "opened a process before the last one closed")
    active = true
    const process = { role, trace: [], reads: [], calls: [] }, counts = {}
    const at = processes.push(process) - 1
    const capabilities = offers(role, at) ?? (role === "rust" || profile === "core" ? core : narrow)
    let history, before, actor
    try {
      await visit({ capabilities, call: async request => {
        let { op, doc, ...fields } = request, reply = null
        assert.equal(doc, op === "reset" ? undefined : "a")
        if (op === "create" || op === "load") {
          assert.equal(history, undefined)
          actor = fields.actor
          history = op === "create" ? [] : saved.length ? carried : v.base
          if (op === "load") {
            assert.equal(fields.data, saved.at(-1) ?? v.input)
            delete fields.data
          }
        } else if (op === "apply") {
          assert.deepEqual([history, fields.data], [[], v.base.map(bytes)])
          history = v.base
          delete fields.data
        } else if (op === "edit") {
          before = history
          history = listCounterEdit(before, actor, ...fields.do)
        } else if (op === "inspect") {
          reply = listCounterCut(history).observation
          process.reads.push(reply)
        } else if (op === "changes") {
          reply = history.map(bytes)
          if (fields.since.length) {
            assert.deepEqual(fields.since, listCounterCut(before).observation.heads)
            reply = reply.slice(before.length)
            op = "delta"
            delete fields.since
          }
        } else if (op === "save") reply = document(history)
        else assert.equal(op, "reset")
        process.trace.push([op, fields])
        counts[op] = (counts[op] ?? 0) + 1
        reply = inject({ role, at, op, call: `${op} ${counts[op]}`, reply, history, v, saved }) ?? reply
        process.calls.push([request, reply])
        if (op === "save") {
          carried = history
          saved.push(reply)
        }
        return reply
      } })
    } finally {
      active = false
    }
  }
  const result = await compressionRoute({ candidate: "candidate", rust: "rust", profile }, v, "forward", writer, reader, session)
  return { processes, saved, result }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], `${r.id}: ${r.error}`)
// Which role a save, or the process at an index, belongs to.
const writerFor = at => at % 2 ? "rust" : "candidate"

test("three files and two live deltas pass through four processes in both roles and with both profiles", async () => {
  const check = [["inspect", {}], ["changes", { since: [] }]], save = [["save", {}]]
  const author = edit => [["edit", { do: [edit] }], ["delta", {}], ...check]
  const load = actor => [["reset", {}], ["load", { actor }], ...check]
  for (const v of vectors) for (const writer of writers) for (const profile of ["compressed-documents", "core"]) {
    const route = await run(v, writer, { profile }), { processes, saved, result: r } = route
    passed(route)
    const reader = writer === "rust" ? "candidate" : "rust"
    assert.deepEqual([r.id, r.order, r.writer, r.reader], [v.id, "forward", writer, reader])
    assert.deepEqual(processes.map(p => p.role), [writer, reader, writer, reader])
    assert.deepEqual(processes.map(p => p.trace), [
      [...v.input ? load("ff") : [["reset", {}], ["create", { actor: "ff" }], ["apply", {}], ...check], ...save],
      [...load("bb"), ...author(v.next), ...save],
      [...load("bc"), ...author(v.last), ...save],
      load("ff"),
    ])
    assert.deepEqual(Object.entries(r.saves), files.map((key, i) => [key, saved[i]]))
    // Exactly the change that each live author made, and only that one.
    const [, next, last] = cuts(v)
    assert.deepEqual([r.next, r.last], [[next.at(-1).bytes], [last.at(-1).bytes]])
    for (const hex of saved) assert.deepEqual([...inspectFile(Buffer.from(hex, "hex")).broken], [])
  }
})

// Worked by hand from the edits, without the model.
const fanned = Array(12).fill(25), t = true
for (const [name, ...expected] of [
  ["tiny-mixed", [-1], [1], []],
  ["tiny-all", [-1], [1], []],
  ["threshold", [107376279502], [107376279502], [107376279501]],
  ["actor-links", [fanned, t, t, t], [fanned, t, t, t], [t, t, t]],
  ["both-links", [fanned, t, t, t], [fanned, t, t, t], [t, t, t]],
  ["both-tables", [128849018820], [128849018819], [128849018819]],
]) test(`hand-worked totals: ${name}`, async () => {
  const [base, next, last] = expected
  for (const writer of writers) {
    const route = await run(find(name), writer)
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads.map(items)), [[base], [base, next], [next, last], [last]])
  }
})

// Each digest covers the three expanded saves of one vector at seed 42. Both
// Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381) wrote these bytes, after inflating
// whatever they compressed. So the synthetic files here have the same columns,
// in the same encoding and with the same sizes, as theirs.
const digests = {
  "tiny-mixed": "16a1493e7608cad5eee8d5cca1788cb9ec70ea3b837a88fa67311c56d6537fcd",
  "tiny-all": "16a1493e7608cad5eee8d5cca1788cb9ec70ea3b837a88fa67311c56d6537fcd",
  "threshold": "31eb22b27a57d4e12deb06522e633581d1445aa6a303e5b06dac430aa7314b1e",
  "seeded-42": "819a3a7b85a79a911beae913ce3f36899c9f197c5117a826af12645d1bd3bfa0",
  "actor-links": "28adbf79e42178adcde2fb3f81340d0e452c0da94cd8a17dd80d0f50eca20fb5",
  "both-links": "bc81d8d89ebc0af3c4d3c323bd4bbf6be6b28aa162bab040d66fdc83172e8656",
  "both-tables": "9fd1613033f4e2199739e7668430ab90357641bf3e673790e74b69f96c753668",
}
test("synthetic files expand to what both pinned products saved", () => {
  assert.deepEqual(Object.fromEntries(vectors.map(v => [v.id, sha256(cuts(v).map(h => document(h, { pack: plain })).join(""))])), digests)
})

// Two small inputs with every flagged column in one stored DEFLATE block, so
// that no zlib version can change them.
const inputs = {
  "tiny-mixed": "856f4a83bf6839af009e010101aa01d4da62265cff774d98a1b6c0ab412e9cb154180e3b1aa839172727569ad127e40709070302130223024004430356020e09090204110413051505210223023403420456045702800104810102830102010200fdff03000301030103007f0002017e00010307010400fbff000102000001020100027f0000017e00027f016c0002030003010101017d0201057d001814007f7d0001007f007f0302",
  "tiny-all": "856f4a83c22ec98c00fd010101aa01d4da62265cff774d98a1b6c0ab412e9cb154180e3b1aa839172727569ad127e40709070b071b072b0748094b085e070e09090a0919091b0a1d0a29072b073c084a095e095f078801098901078b0107010200fdff0300010200fdff0301010200fdff0301010200fdff0300010400fbff7f000201010300fcff7e0001010200fdff0307010400fbff00010200010400fbff00010201010400fbff00027f00010500faff00017e0002010500faff7f016c0002010200fdff0300010200fdff0301010300fcff010101010400fbff7d020105010400fbff7d001814010200fdff007f010400fbff7d000100010200fdff7f00010200fdff7f0302",
}
test("two tiny inputs are pinned, one with a single compressed column per table and one with every column", () => {
  assert.deepEqual(vectors.filter(v => v.input).map(v => [v.id, v.input]), Object.entries(inputs))
  const all = sizes(find("tiny-all").base), specs = table => all.filter(c => c.table === table).map(c => c.spec)
  assert.deepEqual([specs("history").length, specs("operations").length], [7, 14])
  for (const [name, pack, flags] of [
    ["tiny-mixed", (table, spec, data) => spec === 1 ? stored(data) : undefined, { history: [1], operations: [1] }],
    ["tiny-all", (table, spec, data) => stored(data), { history: specs("history"), operations: specs("operations") }],
  ]) {
    const { base } = find(name)
    assert.equal(document(base, { pack }), inputs[name])
    assert.deepEqual(verifyCompressedListCounterDocument(inputs[name], base), flags)
    assert.deepEqual([...inspectFile(Buffer.from(inputs[name], "hex")).broken], [])
  }
})

// Expanded sizes in base, next and last, which the digests above tie to the
// products. 255 and 256 are the two sides of the threshold.
const large = {
  threshold: { "operations 0x57": [255, 256, 257] },
  "seeded-42": { "operations 0x57": [256, 257, 257] },
  "actor-links": { "operations 0x81": [302, 314, 326] },
  "both-links": { "operations 0x81": [302, 314, 326], "operations 0x83": [294, 306, 328] },
  "both-tables": { "history 0x43": [296, 300, 302], "operations 0x57": [301, 302, 303] },
}
test("only the scheduled columns come near 256 bytes, and they reach it exactly", () => {
  for (const v of vectors) {
    const near = {}
    for (const [i, history] of cuts(v).entries()) for (const { table, spec, size } of sizes(history)) {
      if (size > 80) (near[`${table} 0x${spec.toString(16)}`] ??= [])[i] = size
    }
    assert.deepEqual(near, large[v.id] ?? {}, v.id)
    // Exported changes stay below the same threshold, and so uncompressed.
    for (const tx of cuts(v)[2]) assert.ok(tx.bytes.length / 2 < 256)
    assert.ok(cuts(v)[2].length <= 64)
  }
})

test("any seed puts a fresh value column just at the threshold and sums plainly", async () => {
  for (const seed of [0, 1, 2, 3, 7, 2 ** 31 - 1]) {
    const all = compressionVectors(seed), at = all.findIndex(v => v.id === `seeded-${seed}`), v = all[at]
    assert.deepEqual(all.toSpliced(at, 1), vectors.toSpliced(at, 1))
    assert.deepEqual(compressionVectors(seed), all)
    assert.deepEqual(cuts(v).map(h => sizes(h).filter(c => c.size >= 256).map(c => [c.spec, c.size])), [[[0x57, 256]], [[0x57, 257]], [[0x57, 257]]])
    const total = v.base.slice(2).reduce((n, tx) => n + Number(tx.delta), 0)
    for (const writer of writers) {
      const route = await run(v, writer)
      passed(route)
      assert.deepEqual(route.processes.map(p => items(p.reads.at(-1))), [[total], [total - 64], [], []])
    }
  }
})

test("how well a column is compressed is not judged", async () => {
  for (const options of [{ level: 0 }, { level: 1 }, { level: 9 }]) for (const v of vectors) for (const writer of writers) {
    const pack = (table, spec, data) => data.length >= 256 ? deflateRawSync(data, options) : undefined
    passed(await run(v, writer, { inject: p => p.op === "save" ? document(p.history, { pack }) : undefined }))
  }
})

// Save with another rule in every process of the candidate. As the writer it
// saves base and last, and as the reader next.
const all = vectors.map(v => v.id), links = ["actor-links", "both-links", "both-tables"], wide = ["seeded-42", ...links]
const each = (names, key) => Object.fromEntries(names.map(name => [name, key]))
const only = (...chosen) => (table, spec, data) => chosen.includes(table) || chosen.includes(spec) ? from(256)(table, spec, data) : undefined
const unpacked = [{ ...each(wide, "base"), threshold: "last" }, each([...wide, "threshold"], "next")]
for (const [name, pack, asWriter, asReader] of [
  ["compresses from 255 bytes", from(255), { threshold: "base" }, {}],
  ["compresses from 257 bytes", from(257), { "seeded-42": "base" }, { threshold: "next" }],
  ["never compresses", plain, ...unpacked],
  ["always compresses", from(0), each(all, "base"), each(all, "next")],
  ["leaves history plain", only("operations"), { "both-tables": "base" }, { "both-tables": "next" }],
  ["leaves operations plain", only("history"), ...unpacked],
  ["compresses raw values alone", only(0x57), each(links, "base"), each(links, "next")],
]) test(`reject a product that ${name}`, async () => {
  const inject = p => p.role === "candidate" && p.op === "save" ? document(p.history, { pack }) : undefined
  for (const [writer, expected] of [["candidate", asWriter], ["rust", asReader]]) for (const v of vectors) {
    const route = await run(v, writer, { inject }), key = expected[v.id]
    if (!key) {
      passed(route)
      continue
    }
    failedAt(route, `candidate:${labels[files.indexOf(key)]}:${key}:witness`)
    assert.match(route.result.error, /^difference at \$\/compressed\//)
    assert.equal(route.saved.length, files.indexOf(key) + 1)
  }
})

test("one wrong flag on any column of any save fails, though the file means the same", async () => {
  let flips = 0
  for (const v of vectors) for (const [at, history] of cuts(v).entries()) for (const { table, spec } of sizes(history)) {
    const pack = (t, s, data) => (data.length >= 256) !== (t === table && s === spec) ? deflateRawSync(data) : undefined
    const wrong = document(history, { pack })
    assert.doesNotThrow(() => verifyCompressedListCounterDocument(wrong, history))
    const route = await run(v, writerFor(at), { inject: p => p.at === at && p.op === "save" ? wrong : undefined })
    failedAt(route, `candidate:${labels[at]}:${files[at]}:witness`)
    assert.ok(route.result.error.startsWith(`difference at $/compressed/${table}/`), route.result.error)
    assert.equal(route.saved.at(-1), wrong)
    assert.equal(route.processes.length, at + 1)
    flips++
  }
  assert.equal(flips, vectors.length * 3 * 21)
})

// Read the same changes with different semantics. Heads, graph and exports stay
// right, so only the values can expose the fault.
const misread = change => p => {
  const { state, conflicts } = listCounterCut(p.history.map(tx => ({ ...tx, ...change(tx) }))).observation
  return { ...p.reply, state, conflicts }
}
const mapCounters = change => p => JSON.parse(JSON.stringify(p.reply), (_, x) => x?.counter ? { counter: String(change(Number(x.counter))) } : x)
const unlinked = p => ({ ...p.reply, graph: Object.fromEntries(Object.entries(p.reply.graph).map(([h, deps]) => [h, deps.slice(0, 1)])) })
const shorter = p => p.reply.slice(0, -1)
const stale = p => p.saved.at(-1)
// Files with the right flags and a wrong column or row.
const repack = (spec, change) => p => document(p.history, { pack: (table, s, data) =>
  data.length < 256 ? undefined : s === spec ? change(data) : deflateRawSync(data) })
const rewrite = change => p => document(p.history, { change: rows => rows.map(tx => ({ ...tx, ...change(tx) })) })
const recompress = p => {
  const c = new Cursor(Buffer.from(p.reply[0], "hex"), assert.fail)
  c.take(9)
  return [compressedChange(c.sized()).toString("hex")]
}
const lose = n => data => deflateRawSync(data.subarray(0, data.length - n))

const faults = [
  ["a compressed input whose value is not read", "tiny-all", 0, "inspect 1", misread(tx => tx.delta && { delta: "0" }), "base:inspect", /state/],
  ["a sign lost from a compressed input", "tiny-mixed", 0, "inspect 1", mapCounters(Math.abs), "base:inspect", /state/],
  ["a compressed input exported without its last change", "tiny-all", 0, "changes 1", shorter, "base:changes", /length/],
  ["a compressed input returned as the save", "tiny-mixed", 0, "save 1", p => p.v.input, "base:witness", /compressed\/history/],
  ["a flagged column that is not compressed", "both-links", 0, "save 1", repack(0x83, data => data), "base:witness", /compressed column 0x83/],
  ["a compressed column cut short", "seeded-42", 0, "save 1", repack(0x57, data => deflateRawSync(data).subarray(0, -1)), "base:witness", /malformed compressed column 0x57/],
  ["bytes after a compressed column", "both-tables", 0, "save 1", repack(0x43, data => Buffer.concat([deflateRawSync(data), Buffer.alloc(1)])), "base:witness", /trailing data in compressed column 0x43/],
  ["a checksum that does not match", "actor-links", 0, "save 1", p => p.reply.slice(0, 8) + "00000000" + p.reply.slice(16), "base:witness", /chunk-checksum/],
  ["an oversized save", "both-tables", 0, "save 1", () => "00".repeat(4097), "base:save", /evidence budget/],

  ["a total wrapped to 32 bits", "both-tables", 1, "inspect 1", mapCounters(x => x | 0), "base:inspect", /state/],
  ["one successor of each increment not read", "actor-links", 1, "inspect 1", misread(tx => tx.delta && { pred: tx.pred.slice(0, -1) }), "base:inspect", /state|conflicts/],
  ["a conflict merged on load", "both-links", 1, "inspect 1", p => ({ ...p.reply, conflicts: {} }), "base:inspect", /conflicts/],
  ["all but one of each change's dependencies lost", "both-tables", 1, "inspect 1", unlinked, "base:inspect", /graph/],
  ["dependents before their dependencies", "both-tables", 1, "changes 1", p => p.reply.toReversed(), "base:changes", /deps/],
  ["a zero increment without a change", "threshold", 1, "delta 1", () => [], "next:delta", /delta/],
  ["a zero increment missing from its own save", "threshold", 1, "save 1", stale, "next:witness", /actors/],
  ["the 256th value byte missing from its column", "threshold", 1, "save 1", repack(0x57, lose(1)), "next:witness", /wrong value/],
  ["an increment stored with the wrong value", "seeded-42", 1, "save 1", rewrite(tx => tx.actor === "bb" && { delta: "63" }), "next:witness", /wrong value/],
  ["a successor missing from a compressed column", "both-links", 1, "save 1", rewrite(tx => ({ links: tx.links.filter(s => s.actor !== "bb") })), "next:witness", /successor count/],

  ["an increment applied twice after loading", "both-tables", 2, "inspect 1", misread(tx => tx.actor === "bb" && { delta: "-2" }), "next:inspect", /state/],
  ["a delta of every change", "both-tables", 2, "delta 1", p => p.history.map(bytes), "last:delta", /delta/],
  ["a compressed change as the delta", "both-tables", 2, "delta 1", recompress, "last:delta", /delta\/0/],
  ["a delete that removes only the winner", "actor-links", 2, "inspect 2", misread(tx => tx.action === "del" && { pred: tx.pred.slice(-1) }), "last:inspect", /state/],
  ["a delete missing from its own save", "both-links", 2, "save 1", stale, "last:witness", /actors/],
  ["a dependency missing from a compressed column", "both-tables", 2, "save 1", repack(0x43, lose(2)), "last:witness", /dependency|end of data/],

  ["an increment past the threshold lost on the last load", "threshold", 3, "inspect 1", misread(tx => tx.actor === "bc" && { delta: "0" }), "last:inspect", /state/],
  ["a deleted item that returns", "both-links", 3, "inspect 1", misread(tx => tx.action === "del" && { pred: [] }), "last:inspect", /state/],
  ["changed bytes from the last load", "seeded-42", 3, "changes 1", p => [...shorter(p), p.reply.at(-1) + "00"], "last:changes", /changes/],
]
for (const [name, vector, at, call, fault, stage, reason] of faults) test(`reject ${name}`, async () => {
  let injected = 0
  const { result, processes, saved } = await run(find(vector), writerFor(at), { inject: p => {
    if (p.at !== at || p.call !== call) return
    injected++
    const wrong = fault(p)
    assert.notDeepEqual(wrong, p.reply)
    return wrong
  } })
  assert.equal(injected, 1)
  failedAt({ result }, `candidate:${labels[at]}:${stage}`)
  assert.match(result.error, reason)
  // A rejected reply or file never reaches another process, but is kept as
  // evidence unless it was oversized.
  assert.equal(processes.length, at + 1)
  assert.deepEqual(Object.values(result.saves), stage.endsWith(":save") ? saved.slice(0, -1) : saved)
  if (name === "a delta of every change") assert.equal(result.last, null)
})

test("a fault in any process is blamed on its own role", async () => {
  for (const v of [find("tiny-all"), find("both-tables")]) for (const writer of writers) for (const [at, label] of labels.entries()) {
    const route = await run(v, writer, { inject: p => p.at === at && p.call === "changes 1" ? shorter(p) : undefined })
    const role = (at % 2 === 0) === (writer === "candidate") ? "candidate" : "rust"
    failedAt(route, `${role}:${label}:${["base", ...files][at]}:changes`)
    assert.equal(route.processes.length, at + 1)
  }
})

test("a refused request fails, and a broken peer does not", async () => {
  for (const [vector, at, call, stage] of [
    ["tiny-all", 0, "load 1", "load"], ["both-tables", 0, "apply 1", "apply"], ["both-tables", 1, "load 1", "load"],
    ["threshold", 1, "edit 1", "edit"], ["both-links", 2, "save 1", "last:save"], ["seeded-42", 3, "load 1", "load"],
  ]) for (const status of ["failed", "infrastructure-error"]) {
    const route = await run(find(vector), writerFor(at), { inject: p => {
      if (p.at === at && p.call === call) throw Object.assign(Error("request rejected"), { status })
    } })
    failedAt(route, `candidate:${labels[at]}:${stage}`, status)
    assert.equal(route.processes.length, at + 1)
  }
})

const without = all => all.map(c => all.filter(x => x !== c))

test("each process must offer the profile that was scheduled", async () => {
  const v = find("tiny-all"), offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const caps of [[], core, ...without(narrow)]) {
    failedAt(await run(v, "candidate", offer("candidate", caps)), "candidate:prepare:hello")
    // The same product can answer differently when it is opened again.
    failedAt(await run(v, "candidate", offer("candidate", caps, 2)), "candidate:resume:hello")
  }
  for (const caps of [narrow, ...without(core)]) failedAt(await run(v, "candidate", offer("rust", caps)), "rust:edit:hello")
  for (const caps of without(core)) passed(await run(v, "candidate", offer("candidate", [...caps, ...narrow])))
  passed(await run(v, "candidate", { profile: "core", ...offer("candidate", [...core, ...narrow]) }))
})

const hello = capabilities => JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
const answering = capabilities => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(capabilities))})); process.stdin.resume()`] })

test("list counter documents without compression do not opt in", async () => {
  for (const capabilities of [[], ...without(narrow), ...without(core)]) {
    const report = await compressedDocuments("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["compressed-documents", "unsupported", []], report.error)
    assert.ok(!Object.hasOwn(report, "passed"))
  }
})

test("the command never passes an ineligible adapter, and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "compressed-documents-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 2)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "compressed-documents", ...args],
      { encoding: "utf8", cwd: new URL("..", import.meta.url) })
    const { status, stdout } = cli("--adapter", "control", "--manifest", manifest, "--seed", "7", "--json")
    const report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status], [1, "compressed-documents", 7, "unsupported"])
    assert.deepEqual(report.evidence.vectors, compressionVectors(7))
    for (const args of [[], ["--adapter", "control", "--manifest", manifest, "--count", "2"]]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""])
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

// Real processes, each replaying one recorded conversation and nothing else. A
// process used for a second one, or closed too early, exits unsuccessfully.
test("every process is fresh and must exit cleanly", async () => {
  const replay = `
    const [hello, scripts, broken] = JSON.parse(process.argv[1])
    let live = scripts.map((steps, i) => ({ steps, i })), at = -1
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      if (at++ < 0) return console.log(hello)
      live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
      if (!live.length) process.exit(3)
      console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
    }).on("close", () => { process.exitCode = !live.some(({ steps }) => steps.length === at) ? 4 : live[0].i === broken ? 1 : 0 })`
  const v = find("tiny-all")
  for (const writer of writers) {
    const recorded = await run(v, writer)
    passed(recorded)
    const live = broken => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken])])] }
      }
      const peers = { candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "compressed-documents" }
      return compressionRoute(peers, v, "forward", writer, writer === "rust" ? "candidate" : "rust")
    }
    assert.deepEqual(await live(), recorded.result)
    for (const [at, { role }] of recorded.processes.entries()) {
      const result = await live(at)
      failedAt({ result }, `${role}:${labels[at]}:exit`)
      assert.equal(Object.keys(result.saves).length, Math.min(at + 1, 3))
    }
  }
})
