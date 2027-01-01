import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import zlib, { constants, deflateRawSync, deflateSync, inflateRawSync } from "node:zlib"
import { compressedChangeRoute, compressedChanges, compressedChangeVectors } from "../runner/compressed-changes.js"
import { listCounterCut, listCounterEdit } from "../runner/list-counter-model.js"

const vectors = compressedChangeVectors(42)
const find = id => vectors.find(v => v.id === id)
const core = ["core@1", "list@1", "counter@1", "changes@1", "conflicts@1"]
const narrow = ["list-counters@1", "compressed-list-counter-changes@1"]
const policies = ["identity", "threshold"], writers = ["candidate", "rust"]
const labels = ["start", "join", "resume"]
const bytes = tx => tx.bytes

// The four histories of a route, derived here rather than taken from it.
const cache = new Map()
function cuts(v) {
  if (!cache.has(v)) {
    const next = listCounterEdit(v.base, "bb", v.next), last = listCounterEdit(next, "bc", v.last)
    cache.set(v, { base: v.base, next, last, fresh: listCounterEdit(last, "bb", v.fresh) })
  }
  return cache.get(v)
}

// Framing and compression written here, not taken from the runner.
function leb(n) {
  const out = []
  for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128)
  return Buffer.from([...out, n])
}
const sum = (type, data) => createHash("sha256").update(Buffer.concat([Buffer.from([type]), leb(data.length), data])).digest().subarray(0, 4)
const frame = (type, data, checksum) =>
  Buffer.concat([Buffer.from("856f4a83", "hex"), checksum, Buffer.from([type]), leb(data.length), data]).toString("hex")
const plain = body => frame(1, body, sum(1, body))
const packed = (body, options) => frame(2, deflateRawSync(body, options), sum(1, body))
const typeOf = hex => parseInt(hex.slice(16, 18), 16)
function payload(hex) {
  const all = Buffer.from(hex, "hex")
  let at = 9, n = 0, scale = 1
  for (; all[at] > 127; at++, scale *= 128) n += (all[at] - 128) * scale
  n += all[at++] * scale
  assert.equal(all.length, at + n)
  return all.subarray(at)
}
function expand(hex) {
  const body = typeOf(hex) === 2 ? inflateRawSync(payload(hex)) : payload(hex)
  assert.equal(hex.slice(8, 16), sum(1, body).toString("hex"))
  return body
}
const canonical = hex => plain(expand(hex))

// How a product exports one change: a canonical chunk, or the same one compressed.
// The threshold is that of Rust 0.13.0's storage, whatever compression saves. Both
// pinned adapters export plain changes only, so that is what a reference does here
// unless a test says otherwise.
const above = (limit, options) => hex => hex.length / 2 > limit ? packed(payload(hex), options) : hex
const threshold = above(256), always = above(0), never = hex => hex
// Empty stored blocks before the rest add five bytes each and change nothing.
const empty = Buffer.from([0, 0, 0, 255, 255])
const padded = (body, n) => frame(2, Buffer.concat([...Array(n).fill(empty), deflateRawSync(body)]), sum(1, body))
// Each process compresses differently, so that no two export the same carriers.
const distinct = (hex, { at }) => padded(payload(hex), at)

// Live synthetic processes, which share only what one exported and the route
// delivered. Faults replace a reply (inject) or the edit carried out (aim).
async function run(v, writer, options = {}) {
  const { policy = "identity", profile = "compressed-changes", pack = threshold, rust = never,
    inject = () => {}, aim = () => {}, offers = () => {} } = options
  const processes = [], known = new Map(cuts(v).fresh.map(tx => [tx.bytes, tx]))
  async function session(role, visit) {
    const counts = {}, process = { role, at: processes.length, calls: [], reads: [], exports: [], deliveries: [], received: new Map() }
    processes.push(process)
    let history, before
    const capabilities = offers(role, process.at) ?? (role === "rust" || profile === "core" ? core : narrow)
    await visit({ capabilities, call: async request => {
      const { op, doc, since, data } = request
      let reply = null, name = op
      assert.equal(doc, op === "reset" ? undefined : "a")
      if (op === "create") {
        assert.equal(history, undefined)
        history = []
        process.actor = request.actor
      } else if (op === "apply") {
        process.deliveries.push(data)
        for (const carrier of data) {
          const tx = known.get(canonical(carrier))
          assert.ok(tx && !history.includes(tx), "delivered an unknown change, or one twice")
          process.received.set(tx.bytes, carrier)
          history = [...history, tx]
        }
      } else if (op === "edit") {
        assert.equal(request.do.length, 1)
        before = history
        history = listCounterEdit(before, process.actor, aim(process, request.do[0]) ?? request.do[0])
      } else if (op === "inspect") {
        reply = listCounterCut(history).observation
        process.reads.push(reply)
      } else if (op === "changes") {
        let list = history
        if (since.length) {
          assert.deepEqual(since, listCounterCut(before).observation.heads)
          list = history.slice(before.length)
          name = "delta"
        }
        reply = list.map(tx => (role === "rust" ? rust : pack)(tx.bytes, process))
      } else assert.equal(op, "reset")
      counts[name] = (counts[name] ?? 0) + 1
      const call = `${name} ${counts[name]}`
      reply = inject({ role, at: process.at, call, op, data, reply, history, received: process.received }) ?? reply
      if (op === "changes") process.exports.push(reply)
      process.calls.push([request, reply])
      return reply
    } })
  }
  const peers = { candidate: "candidate", rust: "rust", profile }
  const result = await compressedChangeRoute(peers, v, policy, writer, writer === "rust" ? "candidate" : "rust", options.wrap ? options.wrap(session) : session)
  return { processes, result }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.policy} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], `${r.id} ${r.policy}: ${r.error}`)
// Which role writes, so that the candidate is the process at an index.
const writerFor = at => at === 1 ? "rust" : "candidate"

// Every export, in the order that the route asks for them.
const exports = [
  [0, "changes 1", "base:changes"], [0, "delta 1", "next:delta"], [0, "changes 2", "next:changes"],
  [1, "changes 1", "base:changes"], [1, "changes 2", "next:changes"],
  [1, "delta 1", "last:delta"], [1, "changes 3", "last:changes"],
  [0, "changes 3", "last:changes"],
  [2, "changes 1", "last:changes"], [2, "delta 1", "fresh:delta"], [2, "changes 2", "fresh:changes"],
  [1, "changes 4", "fresh:changes"], [0, "changes 4", "fresh:changes"],
]
const keys = exports.map(([at, , key]) => `${labels[at]}:${key}`)

test("three live processes edit and exchange every vector in both roles, policies and capability profiles", async () => {
  const check = [["inspect"], ["changes", []]]
  const receive = [["apply"], ...check], author = (edit, heads) => [["edit", [edit]], ["changes", heads], ...check]
  for (const v of vectors) for (const writer of writers) for (const policy of policies) for (const profile of ["compressed-changes", "core"]) {
    const route = await run(v, writer, { policy, profile }), { processes, result: r } = route
    passed(route)
    const reader = writer === "rust" ? "candidate" : "rust"
    assert.deepEqual([r.id, r.policy, r.writer, r.reader], [v.id, policy, writer, reader])
    assert.deepEqual(processes.map(p => [p.role, p.actor]), [[writer, "bb"], [reader, "bc"], [writer, "bb"]])
    const { base, next, last } = Object.fromEntries(Object.entries(cuts(v)).map(([k, h]) => [k, listCounterCut(h).observation.heads]))
    assert.deepEqual(processes.map(p => p.calls.map(([q]) => [q.op, q.do ?? q.since].filter(Boolean))), [
      [["reset"], ["create"], ...receive, ...author(v.next, base), ...receive, ...receive],
      [["reset"], ["create"], ...receive, ...receive, ...author(v.last, next), ...receive],
      [["reset"], ["create"], ...receive, ...author(v.fresh, last)],
    ])
    assert.deepEqual(Object.keys(r.exports), keys)
  }
})

test("each delivery is exactly what was exported, whatever the carriers", async () => {
  for (const v of vectors) for (const writer of writers) for (const pack of [distinct, threshold, always, never]) {
    const route = await run(v, writer, { pack, rust: pack }), { processes: [a, b, c], result: r } = route
    passed(route)
    // The first has the scheduled mixture. The rest must come from the process
    // named, as a full export or the delta of a single live edit.
    assert.deepEqual(a.deliveries, [v.input, b.exports[2], c.exports[1]])
    assert.deepEqual(b.deliveries, [a.exports[0], a.exports[1], c.exports[1]])
    assert.deepEqual(c.deliveries, [b.exports[3]])
    const { base, next, last, fresh } = cuts(v)
    assert.deepEqual(b.deliveries.map(d => d.map(canonical)), [base.map(bytes), [next.at(-1).bytes], [fresh.at(-1).bytes]])
    assert.deepEqual(c.deliveries[0].map(canonical), last.map(bytes))
    // And the same bytes are kept as evidence.
    for (const [i, key] of keys.entries()) {
      const p = [a, b, c][exports[i][0]], own = keys.filter(k => k.startsWith(labels[p.at] + ":"))
      assert.equal(r.exports[key], p.exports[own.indexOf(key)], key)
    }
    if (pack === distinct) {
      assert.ok(Object.values(r.exports).flat().every(hex => typeOf(hex) === 2))
      for (const i of v.base.keys()) assert.equal(new Set([a, b, c].map(p => p.exports.at(-1)[i])).size, 3)
    }
  }
})

test("the scheduled inputs mix plain changes with stored and back-referenced DEFLATE", () => {
  for (const v of vectors) {
    assert.deepEqual(v.input.map(canonical), v.base.map(bytes), v.id)
    const wide = i => v.id === "wide-receipt" && i === v.base.length - 1
    assert.deepEqual(v.input.map(typeOf), v.base.map((_, i) => i % 2 && !wide(i) ? 1 : 2))
    for (const [i, hex] of v.input.entries()) {
      if (typeOf(hex) === 1) {
        assert.equal(hex, v.base[i].bytes)
        continue
      }
      const data = payload(hex), body = payload(v.base[i].bytes)
      if (v.id === "size-256") {
        assert.equal(data[0] & 7, 5) // final block, dynamic Huffman
      } else if (v.id === "size-257") {
        // One final block with fixed codes, where no literal takes under 8
        // bits. Anything shorter than the body must refer back.
        assert.equal(data[0] & 7, 3)
        assert.ok(data.length < body.length / 4)
      } else {
        // One final stored block, after an empty one in the wide change.
        const block = Buffer.from([1, 0, 0, 0, 0])
        block.writeUInt16LE(body.length, 1)
        block.writeUInt16LE(65535 - body.length, 3)
        assert.deepEqual(data, Buffer.concat([...wide(i) ? [empty] : [], block, body]))
        assert.ok(hex.length > v.base[i].bytes.length, "expected compression that does not help")
      }
    }
  }
  // Compressed by Python's zlib. Repeated here so that a change of input is seen.
  assert.equal(find("size-257").input[0], "856f4a83fbab29c2022363605cc5c8c8c0c0c02a7a9bd184d189298ca980a9fe0663ce30058cf54cf50cf50c00")
})

// Sizes in bytes of the change that makes the list and of the three live edits.
// The threshold policy leaves 256 plain and compresses 257.
const sizes = {
  "size-255": [255, 96, 95, 92], "size-256": [256, 96, 95, 92], "size-257": [257, 96, 95, 92],
  "live-256": [39, 256, 95, 92], "live-257": [39, 257, 95, 92],
  "wide-receipt": [39, 123, 117, 97], "many-heads": [39, 380, 117, 97], "seeded-42": [55, 314, 121, 114],
}
test("changes lie on both sides of 256 bytes, in received histories and in live edits", () => {
  assert.deepEqual(Object.fromEntries(vectors.map(v => {
    const { base, next, last, fresh } = cuts(v)
    const received = base.slice(1).map(tx => tx.bytes.length / 2)
    assert.deepEqual(received, [82, ...Array(base.length - 2).fill(95)].with(v.id === "wide-receipt" ? -1 : 0, v.id === "wide-receipt" ? 380 : 82))
    return [v.id, [base[0], next.at(-1), last.at(-1), fresh.at(-1)].map(tx => tx.bytes.length / 2)]
  })), sizes)
})

// Worked by hand from the edits, without the model. Each is the list's only
// item, as its counters in operation order if there are several.
const all = (n, count) => Array(count).fill(n)
for (const [name, base, next, last, fresh] of [
  ["size-255", [0], [-65], [-64], []],
  ["size-256", [0], [-65], [-64], []],
  ["size-257", [0], [-65], [-64], []],
  ["live-256", [6], [6], [5], []],
  ["live-257", [6], [70], [69], []],
  // The received increment reaches all nine counters, and so does the live one.
  ["wide-receipt", all(6, 9), all(5, 9), [5], [6]],
  // A repeat put keeps the winner alone, which the last increment then reaches.
  ["many-heads", all(1, 9), all(1, 9), [1], [0]],
  ["seeded-42", all(1, 7), all(2147483648, 7), all(0, 7), []],
]) test(`hand-worked counters: ${name}`, async () => {
  const counters = ({ state, conflicts }) => {
    const [{ list }] = Object.values(state), rivals = Object.values(conflicts)
    assert.ok(list.length <= 1 && rivals.length <= list.length)
    return (rivals.length ? Object.values(rivals[0]) : list).map(x => Number(x.counter))
  }
  for (const writer of writers) {
    const route = await run(find(name), writer)
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads.map(counters)), [[base, next, last, fresh], [base, next, last, fresh], [last, fresh]])
  }
})

test("a seed changes one key and no size", async () => {
  for (const seed of [0, 1, 7, 2 ** 31 - 1]) {
    const own = compressedChangeVectors(seed), v = own.at(-1)
    assert.deepEqual(compressedChangeVectors(seed), own)
    assert.deepEqual(own.slice(0, -1), vectors.slice(0, -1))
    assert.equal(v.id, `seeded-${seed}`)
    assert.match(v.base[0].key, /^\ufeff\/~[0-9a-f]{12}$/)
    assert.notEqual(v.base[0].key, vectors.at(-1).base[0].key)
    assert.deepEqual(v.input.map(canonical), v.base.map(bytes))
    assert.deepEqual(cuts(v).fresh.map(tx => tx.bytes.length), cuts(vectors.at(-1)).fresh.map(tx => tx.bytes.length))
    for (const writer of writers) for (const policy of policies) passed(await run(v, writer, { policy }))
  }
})

test("how well a change is compressed is not judged", async () => {
  for (const options of [{ level: 0 }, { level: 9 }, { strategy: constants.Z_FIXED }, { strategy: constants.Z_HUFFMAN_ONLY }]) {
    for (const v of vectors) for (const writer of writers) for (const policy of policies) {
      passed(await run(v, writer, { policy, pack: above(256, options), rust: above(256, options) }))
    }
  }
})

// The first export with the wrong type of carrier, by vector, for a candidate
// that writes and one that reads. A writer imports the scheduled mixture, and a
// reader only the plain changes that the reference exported.
const ids = vectors.map(v => v.id), largeNext = ["live-257", "many-heads", "seeded-42"]
const expectAt = (base, next) => [["start:base:changes", "start:next:delta"], ["join:base:changes", "join:next:changes"]].map(([b, n]) =>
  Object.fromEntries([...base.map(id => [id, b]), ...next.map(id => [id, n])]))
for (const [name, pack, [asWriter, asReader]] of [
  ["compresses from 256 bytes", above(255), expectAt(["size-256"], ["live-256"])],
  ["compresses above 257 bytes", above(257), expectAt(["size-257"], ["live-257"])],
  ["measures the body without its header", hex => payload(hex).length > 256 ? always(hex) : hex, expectAt(["size-257"], ["live-257"])],
  ["never compresses", never, expectAt(["size-257", "wide-receipt"], largeNext)],
  ["always compresses", always, expectAt(ids, [])],
  ["swaps the types", hex => hex.length > 512 ? hex : always(hex), expectAt(ids, [])],
  ["keeps the carriers it received", (hex, { received }) => received.get(hex) ?? threshold(hex), [
    { ...expectAt(ids, [])[0], "size-257": "resume:last:changes" }, expectAt(["size-257", "wide-receipt"], largeNext)[1]]],
]) test(`the threshold policy, and it alone, rejects a product that ${name}`, async () => {
  for (const [writer, expected] of [["candidate", asWriter], ["rust", asReader]]) for (const v of vectors) {
    passed(await run(v, writer, { pack }))
    const route = await run(v, writer, { policy: "threshold", pack }), key = expected[v.id]
    if (!key) {
      passed(route)
      continue
    }
    failedAt(route, "candidate:" + key)
    assert.match(route.result.error, /^difference at \$\/carrier\/\d+$/)
    assert.equal(Object.keys(route.result.exports).at(-1), key)
  }
})

test("the threshold policy is never applied to a reference", async () => {
  for (const v of vectors) for (const writer of writers) for (const rust of [never, always, threshold, above(255), distinct]) {
    passed(await run(v, writer, { policy: "threshold", rust }))
  }
})

test("one wrong carrier in any candidate export fails the threshold policy alone", async () => {
  let flips = 0
  for (const v of vectors) for (const [i, [at, call]] of exports.entries()) {
    const { result } = await run(v, writerFor(at))
    for (const index of result.exports[keys[i]].keys()) {
      const inject = p => p.at === at && p.call === call
        ? p.reply.with(index, typeOf(p.reply[index]) === 2 ? canonical(p.reply[index]) : always(p.reply[index])) : undefined
      passed(await run(v, writerFor(at), { inject }))
      const route = await run(v, writerFor(at), { policy: "threshold", inject })
      failedAt(route, "candidate:" + keys[i])
      assert.equal(route.result.error, `difference at $/carrier/${index}`)
      flips++
    }
  }
  // Two base exports, three after next, four after last and four after fresh.
  // Three of those are deltas of one change.
  const n = vectors.reduce((total, v) => total + v.base.length, 0), count = vectors.length
  assert.equal(flips, 2 * n + 2 * (n + count) + 3 * (n + 2 * count) + 3 * (n + 3 * count) + 3 * count)
})

test("a full export may use another dependency order, which its delivery keeps", async () => {
  for (const v of vectors.filter(v => v.base.length > 2)) for (const writer of writers) for (const policy of policies) {
    // Reverse the siblings, between what they share and what joins them.
    const end = v.id === "wide-receipt" ? -1 : v.base.length
    const reverse = list => [...list.slice(0, 2), ...list.slice(2, end).reverse(), ...list.slice(end)]
    const route = await run(v, writer, { policy, inject: p => p.at === 0 && p.call === "changes 1" ? reverse(p.reply) : undefined })
    passed(route)
    assert.notDeepEqual(reverse(v.base), v.base)
    assert.deepEqual(route.processes[1].deliveries[0].map(canonical), reverse(v.base).map(bytes))
  }
})

// A writing candidate always gets the scheduled mixture. A reading one gets only
// what its reference exports, so with plain references that role says nothing about
// reading compressed changes. One that compresses would show more.
test("a product that refuses some carriers fails where it first receives one", async () => {
  const refuse = when => ({ inject: p => {
    if (p.role === "candidate" && p.op === "apply" && p.data.some(when)) throw Object.assign(Error("apply: request rejected"), { status: "failed" })
  } })
  const compressed = refuse(hex => typeOf(hex) === 2), blocks = refuse(hex => typeOf(hex) === 2 && !(payload(hex)[0] & 1))
  const reader = { "size-257": "base", "wide-receipt": "base", "live-257": "next", "many-heads": "next", "seeded-42": "next" }
  for (const v of vectors) for (const policy of policies) {
    failedAt(await run(v, "candidate", { policy, ...compressed }), "candidate:start:base:apply")
    passed(await run(v, "rust", { policy, ...compressed }))
    const received = await run(v, "rust", { policy, rust: threshold, ...compressed })
    if (reader[v.id]) failedAt(received, `candidate:join:${reader[v.id]}:apply`)
    else passed(received)
    // Only one input has a block before the final one.
    const first = await run(v, "candidate", { policy, ...blocks })
    if (v.id === "wide-receipt") failedAt(first, "candidate:start:base:apply")
    else passed(first)
  }
})

// Faults in one entry. None can be read as a change, whatever its contents.
const envelope = [
  ["the checksum of the compressed chunk", body => frame(2, deflateRawSync(body), sum(2, deflateRawSync(body))), /^chunk-checksum$/],
  ["the checksum of another change", body => frame(1, body, sum(1, Buffer.from("other"))), /^chunk-checksum$/],
  ["a compressed body cut short", body => frame(2, deflateRawSync(body).subarray(0, -1), sum(1, body)), /^malformed compressed change$/],
  ["only an empty first block", body => frame(2, empty, sum(1, body)), /^malformed compressed change$/],
  ["bytes after the compressed body", body => frame(2, Buffer.concat([deflateRawSync(body), Buffer.alloc(1)]), sum(1, body)), /^trailing data in compressed change$/],
  ["a zlib header", body => frame(2, deflateSync(body), sum(1, body)), /^malformed compressed change$/],
  ["a plain body marked as compressed", body => frame(2, body, sum(1, body)), /^malformed compressed change$/],
  ["a compressed body marked as plain", body => frame(1, deflateRawSync(body), sum(1, body)), /^chunk-checksum$/],
  ["a document chunk", body => frame(0, body, sum(0, body)), /^expected chunk type 1 or 2$/],
  ["a byte after the chunk", body => packed(body) + "00", /^expected exactly one chunk$/],
  ["two changes in one entry", body => packed(body) + plain(body), /^expected exactly one chunk$/],
  ["uppercase hex", body => packed(body).toUpperCase(), /^expected lowercase hex$/],
]
// Readable changes, each intact by its own checksum, that are not those expected.
function other(body) {
  const changed = Buffer.from(body)
  changed[changed.length - 1] ^= 1
  return changed
}
const identity = [
  ["the last change missing", list => list.slice(0, -1)],
  ["no changes", () => []],
  ["the last change twice", list => [...list, list.at(-1)]],
  ["a change in both forms", list => [...list, typeOf(list.at(-1)) === 2 ? canonical(list.at(-1)) : always(list.at(-1))]],
  ["another plain change", list => list.with(-1, plain(other(expand(list.at(-1)))))],
  ["another compressed change", list => list.with(-1, packed(other(expand(list.at(-1)))))],
  ["an unrelated change as well", list => [...list, find("size-255").base[0].bytes]],
]
for (const [name, mutate, reason] of [
  ...envelope.map(([name, change, reason]) => [name, list => list.with(-1, change(expand(list.at(-1)))), reason]),
  ...identity.map(([name, change]) => [name, change, /^difference at \$\/(changes|delta)\//]),
]) test(`reject ${name} in every full export and delta`, async () => {
  // The last change is long enough to be compressed at next, and in the exports
  // of wide-receipt's base. Elsewhere it is plain.
  for (const v of [find("live-257"), find("wide-receipt")]) for (const [i, [at, call]] of exports.entries()) for (const policy of policies) {
    let wrong
    const route = await run(v, writerFor(at), { policy, inject: p => {
      if (p.at !== at || p.call !== call) return
      assert.equal(wrong, undefined)
      return wrong = mutate(p.reply)
    } })
    failedAt(route, "candidate:" + keys[i])
    assert.match(route.result.error, reason)
    // Nothing is asked of any process afterwards, so nobody receives it.
    assert.deepEqual(Object.keys(route.result.exports).filter(key => key !== keys[i]), keys.slice(0, i))
    assert.equal(route.processes[at].calls.at(-1)[1], wrong)
    assert.ok(route.processes.flatMap(p => p.deliveries).every(data => data !== wrong))
    // A readable export is kept as evidence of what was wrong.
    if (identity.some(([other]) => other === name)) assert.equal(route.result.exports[keys[i]], wrong)
  }
})

test("reject dependents before their dependencies, a full export as a delta and a delta as a full export", async () => {
  const v = find("live-257")
  for (const [i, [at, call]] of exports.entries()) {
    const delta = call.startsWith("delta")
    for (const [change, reason] of delta ? [[p => p.history.map(tx => threshold(tx.bytes)), /\$\/delta\//]]
      : [[p => p.reply.toReversed(), /\/deps$/], [p => p.reply.slice(-1), /\$\/changes\/length$/]]) {
      const route = await run(v, writerFor(at), { inject: p => p.at === at && p.call === call ? change(p) : undefined })
      failedAt(route, "candidate:" + keys[i])
      assert.match(route.result.error, reason)
    }
  }
})

test("every entry is checked, not just the last", async () => {
  const v = find("many-heads")
  for (let index = 0; index < v.base.length; index++) for (const [, change, reason] of envelope) {
    const inject = p => p.at === 1 && p.call === "changes 1" ? p.reply.with(index, change(expand(p.reply[index]))) : undefined
    const route = await run(v, "rust", { inject })
    failedAt(route, "candidate:join:base:changes")
    assert.match(route.result.error, reason)
  }
})

test("an export is limited by the size of its carriers", async () => {
  const v = find("size-255"), budget = 16384
  // Blocks add five bytes at a time. Another way to compress the second change
  // makes up as much of the remainder as it can.
  const [first, second] = v.base.map(tx => payload(tx.bytes)), total = list => list.join("").length / 2
  const seconds = [plain(second), ...[{ level: 0 }, { level: 9 }, { strategy: constants.Z_HUFFMAN_ONLY }].map(o => packed(second, o))]
  const exact = seconds.map(hex => {
    let n = Math.floor((budget - total([hex, padded(first, 3000)])) / 5) + 3000
    while (total([padded(first, n), hex]) > budget) n--
    return [n, hex]
  }).map(([n, hex]) => [[padded(first, n), hex], [padded(first, n + 1), hex]]).sort(([a], [b]) => total(b) - total(a))[0]
  assert.ok(total(exact[0]) > budget - 5 && total(exact[0]) <= budget && total(exact[1]) > budget)
  assert.deepEqual(exact.map(list => list.map(canonical)), [v.base, v.base].map(h => h.map(bytes)))
  const replace = list => ({ inject: p => p.at === 0 && p.call === "changes 1" ? list : undefined })
  passed(await run(v, "candidate", replace(exact[0])))
  const route = await run(v, "candidate", replace(exact[1]))
  failedAt(route, "candidate:start:base:changes")
  assert.match(route.result.error, /evidence budget/)
  assert.deepEqual(route.result.exports, {})
})

// Read the same changes with different semantics. Exports stay right, so only
// the observation can expose the fault.
const observe = change => p => listCounterCut(change(p.history, p)).observation
const misread = change => p => {
  const { state, conflicts } = listCounterCut(p.history.map(tx => ({ ...tx, ...change(tx, p) }))).observation
  return { ...p.reply, state, conflicts }
}
const isPacked = (tx, p) => typeOf(p.received.get(tx.bytes) ?? tx.bytes) === 2
const rename = (from, to) => p => JSON.parse(JSON.stringify(p.reply).replaceAll(from, to))
for (const [name, vector, at, call, stage, fault, reason] of [
  ["compressed increments are not read", "live-256", 0, "inspect 1", "base:inspect", misread((tx, p) => tx.delta && isPacked(tx, p) && { delta: "0" }), /\$\/state/],
  ["compressed siblings are dropped", "many-heads", 0, "inspect 1", "base:inspect", observe((h, p) => h.filter((tx, i) => i < 2 || !isPacked(tx, p))), /\$\//],
  ["a received compressed join is dropped", "live-257", 1, "inspect 2", "next:inspect", observe((h, p) => h.filter((tx, i) => i < 8 || !isPacked(tx, p))), /\$\//],
  ["a head is named by the hash of its compressed chunk", "live-257", 1, "inspect 2", "next:inspect", p => {
    const tx = p.history.at(-1), data = payload(p.received.get(tx.bytes))
    return rename(tx.hash, createHash("sha256").update(Buffer.concat([Buffer.from([2]), leb(data.length), data])).digest("hex"))(p)
  }, /\$\/(heads|graph)/],
  ["a received change ends with its first block", "wide-receipt", 0, "inspect 1", "base:inspect", observe((h, p) => h.filter(tx => payload(p.received.get(tx.bytes))[0] & 1 || !isPacked(tx, p))), /\$\//],
  ["a received wide increment reaches only the winner", "wide-receipt", 0, "inspect 1", "base:inspect", misread(tx => tx.actor === "dd" && { pred: tx.pred.slice(-1) }), /\$\/(state|conflicts)/],
  ["a live increment misses the counters of a received one", "wide-receipt", 0, "inspect 2", "next:inspect", misread(tx => tx.actor === "bb" && { pred: tx.pred.slice(-1) }), /\$\/(state|conflicts)/],
  ["a long compressed key is cut", "size-257", 0, "inspect 1", "base:inspect", rename("l".repeat(216), "l".repeat(215)), /\$\/state/],
  ["a byte order mark is removed", "seeded-42", 1, "inspect 1", "base:inspect", rename("\ufeff", ""), /\$\//],
  ["a join reaches only the winner", "seeded-42", 1, "inspect 2", "next:inspect", misread(tx => tx.delta && { pred: tx.pred.slice(-1) }), /\$\/(state|conflicts)/],
  ["a conflict is hidden", "many-heads", 1, "inspect 1", "base:inspect", p => ({ ...p.reply, conflicts: {} }), /\$\/conflicts/],
  ["a total wraps to 32 bits", "seeded-42", 0, "inspect 2", "next:inspect", rename('"2147483648"', '"-2147483648"'), /\$\/(state|conflicts)/],
  ["dependencies of a join are lost", "many-heads", 2, "inspect 1", "last:inspect", p => ({ ...p.reply,
    graph: Object.fromEntries(Object.entries(p.reply.graph).map(([hash, deps]) => [hash, deps.slice(0, 1)])) }), /\$\/graph/],
  ["the resumed edit is not seen on return", "live-257", 0, "inspect 4", "fresh:inspect", observe(h => h.slice(0, -1)), /\$\//],
]) test(`reject an observation in which ${name}`, async () => {
  let injected = 0
  // The reference compresses too, so that a reader has received type 2.
  const route = await run(find(vector), writerFor(at), { rust: threshold, inject: p => {
    if (p.at !== at || p.call !== call) return
    injected++
    const wrong = fault(p)
    assert.notDeepEqual(wrong, p.reply)
    return wrong
  } })
  assert.equal(injected, 1)
  failedAt(route, `candidate:${labels[at]}:${stage}`)
  assert.match(route.result.error, reason)
  assert.ok(!Object.hasOwn(route.result.exports, `${labels[at]}:${stage.replace("inspect", "changes")}`))
})

test("a live edit must write the change that was asked for", async () => {
  for (const [vector, at, key, aim] of [
    ["live-257", 0, "next", ([action, path]) => [action, path, "63"]],
    ["wide-receipt", 0, "next", ([, path]) => ["put", path, { counter: "5" }]],
    ["live-256", 0, "next", ([, path]) => ["put", path, { counter: "6" }]],
    ["seeded-42", 1, "last", ([, path]) => ["put", path, { counter: "0" }]],
    ["many-heads", 1, "last", ([, path]) => ["inc", path, "0"]],
    ["size-257", 2, "fresh", ([, path]) => ["inc", path, "1"]],
  ]) for (const policy of policies) {
    let aimed = 0
    const route = await run(find(vector), writerFor(at), { policy, aim: (p, edit) => p.at === at && ++aimed ? aim(edit) : undefined })
    assert.equal(aimed, 1)
    failedAt(route, `candidate:${labels[at]}:${key}:delta`)
    assert.match(route.result.error, /^difference at \$\/delta\//)
  }
})

test("a fault is blamed on the role that made it", async () => {
  const v = find("live-257")
  for (const writer of writers) for (const [i, [at, call]] of exports.entries()) {
    const route = await run(v, writer, { policy: "threshold", inject: p => p.at === at && p.call === call ? [] : undefined })
    failedAt(route, `${writerFor(at) === writer ? "candidate" : "rust"}:${keys[i]}`)
  }
})

const requests = [
  [0, "reset 1", "reset"], [0, "create 1", "create"], [0, "apply 1", "base:apply"], [0, "edit 1", "next:edit"],
  [1, "apply 1", "base:apply"], [1, "apply 2", "next:apply"], [1, "edit 1", "last:edit"], [0, "apply 2", "last:apply"],
  [2, "apply 1", "last:apply"], [2, "inspect 1", "last:inspect"], [2, "edit 1", "fresh:edit"], [1, "apply 3", "fresh:apply"],
  ...exports,
]
test("a refused request fails, and a broken peer does not", async () => {
  const v = find("live-257")
  for (const [at, call, stage] of requests) for (const [properties, status] of [
    [{ status: "failed" }, "failed"], [{ kind: "invalid" }, "failed"], [{ kind: "unsupported" }, "failed"],
    [{ status: "infrastructure-error" }, "infrastructure-error"], [{}, "infrastructure-error"],
  ]) {
    const route = await run(v, writerFor(at), { inject: p => {
      if (p.at === at && p.call === call) throw Object.assign(Error("request rejected " + "x".repeat(600)), properties)
    } })
    failedAt(route, `candidate:${labels[at]}:${stage}`, status)
    assert.equal(route.result.error.length, 512)
    assert.ok(!Object.hasOwn(route.result.exports, `${labels[at]}:${stage}`))
  }
})

test("a mutation must answer null", async () => {
  for (const [at, call, stage] of requests.filter(([, call]) => /^(reset|create|apply|edit)/.test(call))) {
    failedAt(await run(find("size-257"), writerFor(at), { inject: p => p.at === at && p.call === call ? [] : undefined }), `candidate:${labels[at]}:${stage}`)
  }
})

test("a failure of the evaluator's own decompressor is not blamed on a product", async () => {
  const original = zlib.inflateRawSync
  try {
    const route = await run(find("live-257"), "candidate", { inject: p => {
      if (p.at !== 0 || p.call !== "delta 1") return
      zlib.inflateRawSync = () => { throw Object.assign(Error("no memory"), { code: "Z_MEM_ERROR" }) }
      syncBuiltinESMExports()
    } })
    failedAt(route, "candidate:start:next:delta", "infrastructure-error")
  } finally {
    zlib.inflateRawSync = original
    syncBuiltinESMExports()
  }
  passed(await run(find("live-257"), "candidate"))
})

const without = all => all.map(c => all.filter(x => x !== c))

test("each process must offer the profile that was scheduled", async () => {
  const v = find("size-257"), offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const caps of [[], core, ...without(narrow)]) {
    failedAt(await run(v, "candidate", offer("candidate", caps)), "candidate:start:hello")
    failedAt(await run(v, "rust", offer("candidate", caps)), "candidate:join:hello")
    // The same product can answer differently when it is opened again.
    failedAt(await run(v, "candidate", offer("candidate", caps, 2)), "candidate:resume:hello")
  }
  for (const caps of [narrow, ...without(core)]) failedAt(await run(v, "candidate", offer("rust", caps)), "rust:join:hello")
  for (const caps of without(core)) passed(await run(v, "candidate", offer("candidate", [...caps, ...narrow])))
  passed(await run(v, "candidate", { profile: "core", ...offer("candidate", [...core, ...narrow]) }))
})

const hello = capabilities => JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
const answering = capabilities => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(capabilities))})); process.stdin.resume()`] })

test("list counters or compressed documents alone do not opt in", async () => {
  for (const capabilities of [[], ["list-counters@1", "list-counter-documents@1", "compressed-list-counter-documents@1"], ...without(narrow), ...without(core)]) {
    const report = await compressedChanges("control", answering(capabilities), 42, "threshold")
    assert.deepEqual([report.suite, report.policy, report.status, report.results], ["compressed-changes", "threshold", "unsupported", []], report.error)
    assert.ok(!Object.hasOwn(report, "passed"))
  }
  assert.throws(() => compressedChanges("control", answering(narrow), 42, "other"), /identity or threshold/)
})

test("the command reports its policy, never passes an ineligible adapter and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "compressed-changes-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 1)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", ...args], { encoding: "utf8", cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    for (const [args, policy] of [[[], "identity"], [["--profile", "identity"], "identity"], [["--profile", "threshold"], "threshold"]]) {
      const { status, stdout } = cli("compressed-changes", ...common, "--seed", "7", "--json", ...args)
      const report = JSON.parse(stdout)
      assert.deepEqual([status, report.suite, report.policy, report.seed, report.status], [1, "compressed-changes", policy, 7, "unsupported"])
      assert.deepEqual(report.evidence.vectors, compressedChangeVectors(7))
    }
    for (const args of [
      ["compressed-changes"], ["compressed-changes", ...common, "--count", "2"], ["compressed-changes", ...common, "--profile", "other"],
      ["compressed-documents", ...common, "--profile", "threshold"],
    ]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

// Real processes, each replaying one recorded conversation and nothing else. At
// most three are open at once.
const replay = `
  const [hello, scripts, broken, dies] = JSON.parse(process.argv[1])
  let live = scripts.map((steps, i) => ({ steps, i })), at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return console.log(hello)
    live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
    if (!live.length) process.exit(3)
    if (live.length === 1 && live[0].i === broken && at === dies) process.exit(5)
    console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
  }).on("close", () => { process.exitCode = !live.some(({ steps }) => steps.length === at) ? 4 : live[0].i === broken ? 1 : 0 })`
test("real processes get the same conversation, and each must survive it and exit cleanly", async () => {
  const v = find("live-257")
  for (const writer of writers) {
    const recorded = await run(v, writer, { policy: "threshold" })
    passed(recorded)
    const live = (broken, dies) => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken]), dies])] }
      }
      const peers = { candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "compressed-changes" }
      return compressedChangeRoute(peers, v, "threshold", writer, writer === "rust" ? "candidate" : "rust")
    }
    assert.deepEqual(await live(), recorded.result)
    for (const [at, { role, calls }] of recorded.processes.entries()) {
      failedAt({ result: await live(at) }, `${role}:${labels[at]}:exit`)
      // Here it dies instead of answering its only, or second, live delta request.
      const delta = calls.findIndex(([q]) => q.op === "changes" && q.since.length)
      failedAt({ result: await live(at, delta + 1) }, `${role}:${labels[at]}:${["next", "last", "fresh"][at]}:delta`)
    }
  }
})

test("an idle writer's failure stops the inner visit and belongs to the writer", async () => {
  let failOuter, drained = false
  const wrap = session => (role, visit) => {
    if (role === "candidate") {
      const died = new Promise((_, reject) => { failOuter = reject })
      return Promise.race([session(role, visit), died])
    }
    return session(role, peer => visit({ ...peer, call: async request => {
      const reply = await peer.call(request)
      if (request.op === "apply") {
        failOuter(Object.assign(Error("idle: unexpected EOF"), { op: "idle", status: "failed" }))
        await new Promise(resolve => setImmediate(resolve))
        drained = true
      }
      return reply
    } }))
  }
  const route = await run(find("live-257"), "candidate", { wrap })
  failedAt(route, "candidate:start:idle")
  assert.equal(drained, true)
  assert.equal(route.processes.length, 2)
  assert.equal(route.processes[1].calls.at(-1)[0].op, "apply")
  assert.deepEqual(Object.keys(route.result.exports), keys.slice(0, 3))
})
