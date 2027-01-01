import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, deflateSync, inflateRawSync } from "node:zlib"
import { textCut, textEdit } from "../runner/text-model.js"
import { spliceRoute, spliceVectors, textSplices } from "../runner/text-splices.js"

const core = ["core@1", "text@1", "changes@1", "conflicts@1"]
const narrow = ["root-text-splices@1"]
const writers = ["candidate", "rust"]
const bytes = tx => tx.bytes
const heads = history => textCut(history).observation.heads
const escape = key => key.replaceAll("~", "~0").replaceAll("/", "~1")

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
const packed = body => frame(2, deflateRawSync(body), sum(1, body))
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

// How a product exports one change. Empty stored blocks before the rest add five
// bytes each and change nothing, so that no two processes export the same bytes.
const never = hex => hex
const always = hex => packed(payload(hex))
const threshold = hex => hex.length > 512 ? always(hex) : hex
const empty = Buffer.from([0, 0, 0, 255, 255])
const padded = (body, n) => frame(2, Buffer.concat([...Array(n).fill(empty), deflateRawSync(body)]), sum(1, body))
const distinct = (hex, { at }) => padded(payload(hex), at + 1)

function vector(id, key, initial, prefix, steps, actors = {}) {
  const splice = ([index, count, insert]) => ["splice", [key], index, count, insert]
  const { left, right, ...single } = steps
  const base = prefix.map(splice).reduce((h, edit) => textEdit(h, "aa", edit), textEdit([], "aa", ["put", [key], { text: initial }]))
  return { id, ...actors, base, input: base.map(tx => threshold(tx.bytes)), left: left.map(splice), right: right.map(splice),
    ...Object.fromEntries(Object.entries(single).map(([label, edit]) => [label, splice(edit)])) }
}

// Small enough to work by hand. The key needs both pointer escapes, the accent
// is a scalar of its own, and every process edits beside an astral scalar.
const mixed = vector("mixed", "a/~", "a💡b", [[1, 0, "e\u0301"]], {
  left: [[3, 1, "L"], [5, 0, "!"]], right: [[3, 0, "R"], [0, 0, ""], [0, 1, "A"]],
  next: [3, 1, "N"], late: [3, 1, "r"], last: [7, 1, "💡"], fresh: [0, 3, ""],
})
// Identical letters, where only the change tells which one an edit named. The
// creation is compressed, next has no effect and fresh leaves no text.
const same = vector("same", "\ufeffk", "é".repeat(130) + "💡y", [], {
  left: [[130, 1, "é"]], right: [[0, 1, ""]], next: [0, 0, ""], late: [130, 1, "Z"], last: [130, 1, ""], fresh: [0, 130, ""],
}, { leftActor: "cc", rightActor: "bb00" })
const own = [mixed, same]
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]

// Each process's history at each step, derived here rather than taken from a route.
const cache = new Map()
function plan(v) {
  if (cache.has(v)) return cache.get(v)
  const [aa, bb] = actorsOf(v), since = (h, n) => h.slice(n)
  const write = (h, actor, edits) => edits.reduce((all, edit) => [...all, textEdit(all.at(-1), actor, edit)], [h])
  const left = write(v.base, aa, v.left), right = write(v.base, bb, v.right)
  const joined = [...left.at(-1), ...since(right.at(-1), v.base.length)], next = write(joined, aa, [v.next])
  const late = write(right.at(-1), bb, [v.late])
  const met = [...late.at(-1), ...since(left.at(-1), v.base.length), ...since(next[1], joined.length)]
  const last = write(met, bb, [v.last]), fresh = write(last[1], aa, [v.fresh])
  const latest = [...next[1], ...since(late[1], late[0].length)], after = [...latest, ...since(last[1], met.length)]
  const returned = [...after, ...since(fresh[1], last[1].length)]
  const author = (label, all) => all.slice(1).map((h, i) => ({ stage: `${label}:${i}`, before: all[i], history: h, edit: true }))
  const receive = (label, before, history) => ({ stage: label, before, history })
  const result = [
    [receive("base", [], v.base), ...author("left", left), receive("joined", left.at(-1), joined), ...author("next", next),
      receive("late", next[1], latest), receive("last", latest, after), receive("return", after, returned)],
    [receive("base", [], v.base), ...author("right", right), ...author("late", late), receive("joined", late[1], met),
      ...author("last", last), receive("return", last[1], [...last[1], ...since(fresh[1], last[1].length)])],
    [receive("fresh:base", [], last[1]), ...author("fresh:fresh", fresh)],
  ]
  cache.set(v, result)
  return result
}
// Every request of a process, by its name and count, with the stage it belongs to.
function requests(v, at) {
  const counts = {}, fresh = at === 2 ? "fresh:" : "", list = []
  const add = (name, stage, step = {}) => {
    counts[name] = (counts[name] ?? 0) + 1
    list.push({ ...step, at, call: `${name} ${counts[name]}`, stage })
  }
  add("reset", fresh + "reset")
  add("create", fresh + "create")
  for (const step of plan(v)[at]) {
    const { stage, edit, before, history } = step
    if (edit) {
      add("edit", stage + ":edit", step)
      add("delta", stage + ":delta", step)
    } else if (history.length > before.length) add("apply", stage.endsWith("base") ? fresh + "import" : stage + ":apply", step)
    add("inspect", stage + ":inspect", step)
    add("changes", stage + ":changes", step)
  }
  return list
}
const all = v => [0, 1, 2].flatMap(at => requests(v, at))
const exported = v => all(v).filter(({ call }) => /^(changes|delta)/.test(call))

// Live synthetic processes, which share only what one exported and the route
// delivered. Faults replace a reply (inject) or the edit carried out (aim).
async function run(v, writer, { profile = "text-splices", pack = threshold, rust = never, spans = false,
  inject = () => {}, aim = () => {}, offers = () => {}, wrap = x => x } = {}) {
  const processes = [], known = new Map()
  for (const steps of plan(v)) for (const { history } of steps) for (const tx of history) known.set(tx.bytes, tx)
  async function session(role, visit) {
    const counts = {}, process = { role, at: processes.length, calls: [], reads: [], exports: {}, deliveries: [] }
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
          assert.ok(tx.deps.every(dep => history.some(({ hash }) => hash === dep)), "delivered a change before its dependency")
          history = [...history, tx]
        }
      } else if (op === "edit") {
        assert.equal(request.do.length, 1)
        before = history
        const predicted = textEdit(before, process.actor, aim(process, request.do[0]) ?? request.do[0])
        history = predicted.map(tx => known.get(tx.bytes) ?? tx)
      } else if (op === "inspect") {
        reply = textCut(history).observation
        process.reads.push(Object.values(reply.state)[0].text)
        if (spans) {
          const [[path, { text }]] = Object.keys(reply.objects).map(path => [path, Object.values(reply.state)[0]])
          reply = { ...reply, marks: {}, spans: text ? { [path]: [{ text }] } : {} }
        }
      } else if (op === "changes") {
        let list = history
        if (since.length) {
          assert.deepEqual(since, heads(before))
          list = history.slice(before.length)
          name = "delta"
        }
        reply = list.map(tx => (role === "rust" ? rust : pack)(tx.bytes, process))
      } else assert.equal(op, "reset")
      counts[name] = (counts[name] ?? 0) + 1
      const call = `${name} ${counts[name]}`
      reply = inject({ role, at: process.at, call, op, data, reply, history }) ?? reply
      if (op === "changes") process.exports[call] = reply
      process.calls.push([request, reply])
      return reply
    } })
  }
  const peers = { candidate: "candidate", rust: "rust", profile }
  const result = await spliceRoute(peers, v, "fork", writer, writer === "rust" ? "candidate" : "rust", wrap(session))
  return { processes, result }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], `${r.id}: ${r.error}`)
// Which role writes, so that the candidate is the process at an index.
const writerFor = at => at === 1 ? "rust" : "candidate"
const on = (at, call, f) => p => p.at === at && p.call === call ? f(p) : undefined
const scheduled = spliceVectors(42)

test("the runner schedules its vectors on a compressed creation once that is long enough", () => {
  assert.ok(scheduled.length)
  assert.equal(new Set(scheduled.map(v => v.id)).size, scheduled.length)
  assert.deepEqual(spliceVectors(42), scheduled)
  for (const v of scheduled) {
    assert.deepEqual(v.input.map(canonical), v.base.map(bytes), v.id)
    assert.deepEqual(v.input.map(typeOf), v.base.map((tx, i) => !i && tx.bytes.length > 512 ? 2 : 1), v.id)
    assert.equal(typeof v.base[0].hash, "string")
  }
  assert.ok(scheduled.some(v => typeOf(v.input[0]) === 2))
})

test("two live processes and a resumed writer follow the schedule in both roles and profiles", async () => {
  for (const v of [...own, ...scheduled]) for (const writer of writers) for (const profile of ["text-splices", "core"]) {
    const route = await run(v, writer, { profile }), { processes, result: r } = route
    passed(route)
    const reader = writer === "rust" ? "candidate" : "rust", [a, b] = actorsOf(v)
    assert.deepEqual([r.id, r.writer, r.reader], [v.id, writer, reader])
    assert.deepEqual(processes.map(p => [p.role, p.actor]), [[writer, a], [reader, b], [writer, a]])
    const edits = [[...v.left, v.next], [...v.right, v.late, v.last], [v.fresh]]
    for (const [at, { calls }] of processes.entries()) {
      // Every edit is asked for even when it has no effect. Nothing is applied then.
      assert.deepEqual(calls.filter(([q]) => q.op === "edit").map(([q]) => q.do), edits[at].map(edit => [edit]))
      assert.deepEqual(calls.map(([q]) => q.op === "changes" && q.since.length ? "delta" : q.op), requests(v, at).map(({ call }) => call.split(" ")[0]))
      const deltas = calls.filter(([q]) => q.since?.length).map(([q]) => q.since)
      assert.deepEqual(deltas, plan(v)[at].filter(step => step.edit).map(step => heads(step.before)))
    }
  }
})

test("each delivery is exactly what was exported, and the resumed writer starts from the other replica's", async () => {
  for (const v of [...own, ...scheduled]) for (const writer of writers) for (const pack of [distinct, threshold, always, never]) {
    const route = await run(v, writer, { pack, rust: pack }), { processes: [a, b, c], result: r } = route
    passed(route)
    const deltas = (p, from, to) => Object.entries(p.exports).filter(([call]) => call.startsWith("delta")).slice(from, to).flatMap(([, list]) => list)
    const left = deltas(a, 0, v.left.length), next = deltas(a, v.left.length), fresh = deltas(c, 0)
    const right = deltas(b, 0, v.right.length), late = deltas(b, v.right.length, v.right.length + 1), last = deltas(b, v.right.length + 1)
    const full = Object.entries(b.exports).filter(([call]) => call.startsWith("changes")).at(-2)[1]
    const sent = (...batches) => batches.filter(batch => batch.length)
    assert.deepEqual(a.deliveries, sent(v.input, right, late, last, fresh))
    assert.deepEqual(b.deliveries, sent(v.input, [...left, ...next], fresh))
    assert.deepEqual(c.deliveries, [full])
    assert.equal(c.deliveries[0], r.handover)
    // The reader's order, in which late comes before what the writer did.
    assert.deepEqual(full.map(canonical), plan(v)[2][0].history.map(bytes))
    assert.deepEqual([r.left, r.right, r.next, r.late, r.last, r.fresh], [left, right, next, late, last, fresh])
    if (pack === distinct) {
      assert.ok([a, b, c].flatMap(p => Object.values(p.exports).flat()).every(hex => typeOf(hex) === 2))
      assert.notDeepEqual(full, full.map(always))
      assert.equal(new Set([a, b, c].map(p => Object.values(p.exports).at(-1)[0])).size, 3)
    }
  }
})

test("the resumed writer continues its own sequence after everything it is given", () => {
  for (const v of [...own, ...scheduled]) {
    const [{ history: before }, { history }] = plan(v)[2], [tx] = history.slice(before.length), [actor] = actorsOf(v)
    if (!tx) continue
    assert.equal(tx.actor, actor)
    assert.equal(tx.seq, before.filter(tx => tx.actor === actor).length + 1)
    assert.deepEqual(tx.deps, heads(before))
  }
})

// Worked by hand from the splices, without the model. Later counters come first
// at one gap, and then the greater actor.
const e = "e\u0301", many = "é".repeat(130)
for (const [v, expected] of [
  [mixed, [
    [`a${e}💡b`, `a${e}Lb`, `a${e}Lb!`, `A${e}RLb!`, `A${e}NLb!`, `A${e}rNLb!`, `A${e}rNLb💡`, "rNLb💡"],
    [`a${e}💡b`, `a${e}R💡b`, `a${e}R💡b`, `A${e}R💡b`, `A${e}r💡b`, `A${e}rNLb!`, `A${e}rNLb💡`, "rNLb💡"],
    [`A${e}rNLb💡`, "rNLb💡"],
  ]],
  [same, [
    [many + "💡y", many + "éy", many + "y", many + "y", many + "Z", many, ""],
    [many + "💡y", many.slice(1) + "💡y", many.slice(1) + "💡Z", many + "Z", many, ""],
    [many, ""],
  ]],
]) test(`hand-worked texts: ${v.id}`, async () => {
  for (const writer of writers) {
    const route = await run(v, writer)
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads), expected)
  }
})

// Whether an entry is a change that an honest route contains.
const honest = new Set(all(mixed).flatMap(({ history = [] }) => history.map(bytes)))
const intact = hex => honest.has(canonical(hex))

// Faults in one entry. None can be read as a change, whatever its contents.
const envelope = [
  ["the checksum of the compressed chunk", body => frame(2, deflateRawSync(body), sum(2, deflateRawSync(body))), /^chunk-checksum$/],
  ["the checksum of another change", body => frame(1, body, sum(1, Buffer.from("other"))), /^chunk-checksum$/],
  ["a compressed body cut short", body => frame(2, deflateRawSync(body).subarray(0, -1), sum(1, body)), /^malformed compressed change$/],
  ["bytes after the compressed body", body => frame(2, Buffer.concat([deflateRawSync(body), Buffer.alloc(1)]), sum(1, body)), /^trailing data in compressed change$/],
  ["a zlib header", body => frame(2, deflateSync(body), sum(1, body)), /^malformed compressed change$/],
  ["a compressed body marked as plain", body => frame(1, deflateRawSync(body), sum(1, body)), /^chunk-checksum$/],
  ["a document chunk", body => frame(0, body, sum(0, body)), /^expected chunk type 1 or 2$/],
  ["a byte after the chunk", body => packed(body) + "00", /^expected exactly one chunk$/],
  ["two changes in one entry", body => packed(body) + plain(body), /^expected exactly one chunk$/],
  ["uppercase hex", body => packed(body).toUpperCase(), /^expected lowercase hex$/],
  ["no chunk", () => "00", /./],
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
  ["an unrelated change as well", list => [...list, same.base[0].bytes]],
]
for (const [name, mutate, reason] of [
  ...envelope.map(([name, change, reason]) => [name, list => list.with(-1, change(expand(list.at(-1)))), reason]),
  ...identity.map(([name, change]) => [name, change, /^difference at \$\/(changes|delta)\//]),
]) test(`reject ${name} in every full export and delta`, async () => {
  let faults = 0
  for (const { at, call, stage, before, history } of exported(mixed)) {
    if (call.startsWith("delta") && before.length === history.length) continue
    let wrong
    const route = await run(mixed, writerFor(at), { inject: on(at, call, p => {
      assert.equal(wrong, undefined)
      faults++
      return wrong = mutate(p.reply)
    }) })
    failedAt(route, "candidate:" + stage)
    assert.match(route.result.error, reason)
    // Nothing is asked of any process afterwards, so nobody receives it.
    assert.equal(route.processes[at].calls.at(-1)[1], wrong)
    assert.ok(route.processes.flatMap(p => p.deliveries).every(data => data !== wrong && data.every(intact)))
  }
  assert.ok(faults > 20)
})
test("every entry of the handed-over history is checked, not just the last", async () => {
  const index = plan(mixed)[2][0].history.length
  const { call, stage } = exported(mixed).filter(x => x.at === 1).at(-2)
  for (let i = 0; i < index; i++) for (const [, change, reason] of envelope) {
    const route = await run(mixed, "rust", { inject: on(1, call, p => p.reply.with(i, change(expand(p.reply[i])))) })
    failedAt(route, "candidate:" + stage)
    assert.match(route.result.error, reason)
    assert.equal(route.processes.length, 2)
    assert.ok(!Object.hasOwn(route.result, "handover"))
  }
})

test("an edit without effect exports nothing, and is not delivered", async () => {
  for (const [v, label] of [[mixed, "right:1"], [same, "next:0"]]) {
    const { at, call, stage } = exported(v).find(({ stage }) => stage === label + ":delta")
    const own = v.base.at(-1).bytes
    for (const wrong of [[own], [always(own)]]) {
      const route = await run(v, writerFor(at), { inject: on(at, call, () => wrong) })
      failedAt(route, "candidate:" + stage)
      assert.match(route.result.error, /^difference at \$\/delta/)
    }
  }
})

test("a full export may use another dependency order, which the handover keeps", async () => {
  const { call } = exported(mixed).filter(x => x.at === 1).at(-2), base = mixed.base.length
  // The writer's branch first, as its own process would export it.
  const reorder = list => {
    const sorted = list.map(canonical), leftFirst = plan(mixed)[0].at(-2).history.map(bytes)
    return leftFirst.map(hex => list[sorted.indexOf(hex)])
  }
  for (const writer of writers) {
    const route = await run(mixed, writer, { pack: distinct, rust: distinct, inject: on(1, call, p => reorder(p.reply)) })
    passed(route)
    const { processes: [, b, c], result } = route
    assert.equal(c.deliveries[0], result.handover)
    assert.equal(c.deliveries[0], b.exports[call])
    assert.notDeepEqual(result.handover.map(canonical), plan(mixed)[2][0].history.map(bytes))
    const reversed = await run(mixed, "rust", { inject: on(1, call, p => [...p.reply.slice(0, base), ...p.reply.slice(base).reverse()]) })
    failedAt(reversed, "candidate:last:0:changes")
    assert.match(reversed.result.error, /\/deps$/)
  }
})

test("an export is limited by the size of its carriers", async () => {
  const budget = 16384, [first, ...rest] = mixed.base.map(tx => tx.bytes), total = list => list.join("").length / 2
  const fill = n => [padded(payload(first), n), ...rest]
  let n = Math.floor((budget - total(fill(0))) / 5) + 1
  while (total(fill(n)) > budget) n--
  assert.ok(total(fill(n)) > budget - 5 && total(fill(n + 1)) > budget)
  passed(await run(mixed, "candidate", { inject: on(0, "changes 1", () => fill(n)) }))
  const route = await run(mixed, "candidate", { inject: on(0, "changes 1", () => fill(n + 1)) })
  failedAt(route, "candidate:base:changes")
  assert.match(route.result.error, /evidence budget/)
  assert.equal(route.processes.length, 1)
})

// Exports stay right, so only the observation can expose these faults.
const rewrite = f => p => {
  const [[key, { text }]] = Object.entries(p.reply.state)
  return { ...p.reply, state: { [key]: { text: f(text) } } }
}
const field = (name, f) => p => ({ ...p.reply, [name]: f(p.reply[name], p) })
const without = f => p => textCut(p.history.filter((tx, i) => !f(tx, i, p))).observation
for (const [name, v, at, stage, fault, reason] of [
  ["text is normalized", mixed, 0, "base", rewrite(s => s.normalize("NFC")), /\$\/state/],
  ["an astral scalar is lost", mixed, 1, "base", rewrite(s => s.replace("💡", "\ufffd")), /\$\/state/],
  ["concurrent insertions are in the other order", mixed, 0, "joined", rewrite(s => s.replace("RL", "LR")), /\$\/state/],
  ["concurrent insertions are in the other order", mixed, 1, "joined", rewrite(s => s.replace("rN", "Nr")), /\$\/state/],
  ["a deleted scalar returns", mixed, 0, "late", rewrite(s => s + "💡"), /\$\/state/],
  ["one of several identical letters is lost", same, 1, "joined", rewrite(s => s.slice(1)), /\$\/state/],
  ["a byte order mark is removed from the key", same, 0, "base", p => JSON.parse(JSON.stringify(p.reply).replaceAll("\ufeff", "")), /\$\/(state|objects)/],
  ["an emptied text disappears", same, 0, "return", p => ({ ...p.reply, state: {}, objects: {} }), /\$\/(state|objects)/],
  ["the text is a scalar string", mixed, 2, "fresh:base", p => ({ ...p.reply, state: { "a/~": { str: p.reply.state["a/~"].text } } }), /\$\/state/],
  ["the text has another ID", mixed, 2, "fresh:fresh:0", field("objects", () => ({ "/a~1~0": "1@bb" })), /\$\/objects/],
  ["the path of the text is not escaped", mixed, 0, "base", field("objects", x => ({ "/a/~": x["/a~1~0"] })), /\$\/objects/],
  ["a splice is taken for a conflict", mixed, 0, "joined", field("conflicts", () => ({ "/a~1~0": { "1@aa": { text: "R" }, "2@bb": { text: "L" } } })), /\$\/conflicts/],
  ["a head is missing after a join", mixed, 0, "late", field("heads", x => x.slice(1)), /\$\/heads/],
  ["a join has lost a dependency", mixed, 1, "last:0", field("graph", (x, p) => ({ ...x, [p.history.at(-1).hash]: p.history.at(-1).deps.slice(1) })), /\$\/graph/],
  ["a change has another actor", mixed, 2, "fresh:fresh:0", field("actors", (x, p) => ({ ...x, [p.history.at(-1).hash]: "bc" })), /\$\/actors/],
  ["the resumed edit is not seen on return", mixed, 0, "return", without((tx, i, p) => i === p.history.length - 1), /\$\//],
  ["the resumed edit is not seen on return", mixed, 1, "return", without((tx, i, p) => i === p.history.length - 1), /\$\//],
  ["late is not seen by the writer", mixed, 0, "late", without((tx, i, p) => i === p.history.length - 1), /\$\//],
]) test(`reject an observation in which ${name}: ${v.id}, process ${at} at ${stage}`, async () => {
  const { call } = all(v).find(x => x.at === at && x.stage === stage + ":inspect")
  let injected = 0
  const route = await run(v, writerFor(at), { inject: on(at, call, p => {
    injected++
    const wrong = fault(p)
    assert.notDeepEqual(wrong, p.reply)
    return wrong
  }) })
  assert.equal(injected, 1)
  failedAt(route, `candidate:${stage}:inspect`)
  assert.match(route.result.error, reason)
  assert.equal(route.processes[at].calls.at(-1)[0].op, "inspect")
})

test("spans are optional, but must describe the same unmarked text when reported", async () => {
  for (const v of [...own, ...scheduled]) for (const writer of writers) passed(await run(v, writer, { spans: true }))
  for (const v of own) for (const { at, call, stage, history } of all(v).filter(({ call }) => call.startsWith("inspect"))) {
    const { state, objects } = textCut(history).observation, [[key, { text }]] = Object.entries(state), [path] = Object.keys(objects)
    const wrong = text ? [{}, { [path]: [] }, { [path]: [{ text: text + "x" }] }, { [path]: [{ text, marks: { bold: { bool: true } } }] },
      { [path]: [{ text }, { block: {} }] }, { [path + "x"]: [{ text }] }, { [path]: [{ text }], "/other": [{ text }] },
      ...("/" + key === path ? [] : [{ ["/" + key]: [{ text }] }])]
      : [{ [path]: [] }, { [path]: [{ text: "" }] }, { [path]: [{ text: "é" }] }]
    for (const spans of wrong) {
      const route = await run(v, writerFor(at), { spans: true, inject: on(at, call, p => ({ ...p.reply, spans })) })
      failedAt(route, `candidate:${stage}`)
      assert.match(route.result.error, /\$\/spans/)
    }
    // Right spans do not excuse a wrong text, nor an unmarked one with marks.
    for (const change of [{ state: { [key]: { text: text + "x" } } }, { marks: { [path]: [{ name: "bold", start: 0, end: 1, value: { bool: true } }] } }]) {
      failedAt(await run(v, writerFor(at), { spans: true, inject: on(at, call, p => ({ ...p.reply, ...change })) }), `candidate:${stage}`)
    }
  }
})

test("a live splice must write the change that was asked for", async () => {
  const splice = (index, count, insert) => ([, path]) => ["splice", path, index, count, insert]
  for (const [v, at, stage, aim] of [
    // The text reads the same in each of these, and only the change is wrong.
    [same, 1, "right:0", splice(1, 1, "")],
    [same, 0, "left:0", splice(129, 2, "éé")],
    [same, 0, "next:0", splice(0, 1, "é")],
    [mixed, 1, "right:1", splice(0, 1, "a")],
    [mixed, 0, "next:0", splice(2, 2, "\u0301N")],
    // Here it does not. Positions count scalars, not clusters or code units.
    [mixed, 0, "left:0", splice(2, 1, "L")],
    [mixed, 1, "late:0", splice(4, 1, "r")],
    [mixed, 1, "last:0", splice(6, 1, "💡")],
    [mixed, 2, "fresh:fresh:0", splice(0, 2, "")],
    [same, 2, "fresh:fresh:0", splice(0, 129, "")],
  ]) {
    let edits = 0, aimed = 0
    const index = all(v).filter(x => x.at === at && x.call.startsWith("edit")).findIndex(x => x.stage === stage + ":edit")
    const route = await run(v, writerFor(at), { aim: (p, edit) => p.at === at && edits++ === index ? (aimed++, aim(edit)) : undefined })
    assert.equal(aimed, 1)
    failedAt(route, `candidate:${stage}:delta`)
    assert.match(route.result.error, /^difference at \$\/delta/)
  }
})

test("a resumed writer must keep its actor", async () => {
  for (const actor of ["bc", "dd"]) {
    const wrong = textEdit(plan(mixed)[2][0].history, actor, mixed.fresh).at(-1).bytes
    for (const pack of [never, always]) {
      const route = await run(mixed, "candidate", { inject: on(2, "delta 1", () => [pack(wrong)]) })
      failedAt(route, "candidate:fresh:fresh:0:delta")
      assert.ok(!Object.hasOwn(route.result, "fresh"))
    }
  }
})

test("a product that refuses compressed changes fails where it first receives one", async () => {
  const refuse = { inject: p => {
    if (p.role === "candidate" && p.op === "apply" && p.data.some(hex => typeOf(hex) === 2)) throw Object.assign(Error("apply: request rejected"), { status: "failed" })
  } }
  // Both roles get the scheduled creation, and only the resumed writer gets what its peer chose.
  for (const writer of writers) failedAt(await run(same, writer, refuse), "candidate:import")
  passed(await run(mixed, "candidate", refuse))
  const { call } = exported(mixed).filter(x => x.at === 1).at(-2)
  const handed = await run(mixed, "candidate", { inject: p => on(1, call, p => p.reply.map(always))(p) ?? refuse.inject(p) })
  failedAt(handed, "candidate:fresh:import")
})

test("a refused request fails, and a broken peer does not", async () => {
  for (const v of own) for (const { at, call, stage } of all(v)) for (const [properties, status] of [
    [{ status: "failed" }, "failed"], [{ status: "infrastructure-error" }, "infrastructure-error"], [{}, "infrastructure-error"],
  ]) {
    const route = await run(v, writerFor(at), { inject: on(at, call, () => { throw Object.assign(Error("request rejected " + "x".repeat(600)), properties) }) })
    failedAt(route, "candidate:" + stage, status)
    assert.equal(route.result.error.length, 512)
  }
})

test("a fault is blamed on the role that made it", async () => {
  for (const writer of writers) for (const { at, call, stage, before, history } of exported(mixed)) {
    if (call.startsWith("delta") && before.length === history.length) continue
    failedAt(await run(mixed, writer, { inject: on(at, call, () => []) }), `${writerFor(at) === writer ? "candidate" : "rust"}:${stage}`)
  }
})

test("a mutation must answer null", async () => {
  for (const { at, call, stage } of all(mixed).filter(({ call }) => /^(reset|create|apply|edit)/.test(call))) {
    failedAt(await run(mixed, writerFor(at), { inject: on(at, call, () => []) }), "candidate:" + stage)
  }
})

// A peer that exits while another is answering. The outstanding reply is awaited,
// and nothing more is asked of anybody.
test("an idle peer's failure stops every handle and belongs to that peer", async () => {
  for (const [victim, busy, prefix] of [[0, 1, ""], [0, 2, ""], [1, 2, ""], [1, 0, ""], [2, 0, "fresh:"], [2, 1, "fresh:"]]) {
    for (const { call } of requests(mixed, busy).filter(x => busy === 2 || victim !== 2 || x.stage.startsWith("return"))) {
      const fails = []
      let opened = 0, drained = false
      const wrap = session => (role, visit) => {
        const at = opened++, died = new Promise((_, reject) => { fails[at] = reject })
        died.catch(() => {})
        let calls = 0
        return Promise.race([died, session(role, peer => visit({ ...peer, call: async request => {
          const reply = await peer.call(request), target = requests(mixed, at)[calls++]
          if (at === busy && target.call === call && fails[victim]) {
            fails[victim](Object.assign(Error("idle: unexpected EOF"), { op: "idle", status: "failed" }))
            await new Promise(resolve => setImmediate(resolve))
            drained = true
          }
          return reply
        } }))])
      }
      const route = await run(mixed, "candidate", { wrap })
      if (!drained) {
        // The victim was not open yet.
        passed(route)
        assert.ok(busy < victim)
        continue
      }
      failedAt(route, `${victim === 1 ? "rust" : "candidate"}:${prefix}idle`)
      assert.equal(route.result.error, "idle: unexpected EOF")
      const asked = requests(mixed, busy).findIndex(x => x.call === call) + 1
      assert.equal(route.processes[busy].calls.length, asked)
      const totals = route.processes.map(p => p.calls.length)
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(route.processes.map(p => p.calls.length), totals)
    }
  }
})

const partial = core.map(c => core.filter(x => x !== c))
test("each process must offer the profile that was scheduled", async () => {
  const offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const caps of [[], core, ...partial]) {
    for (const writer of writers) failedAt(await run(mixed, writer, offer("candidate", caps)), "candidate:hello")
    // The same product can answer differently when it is opened again.
    failedAt(await run(mixed, "candidate", offer("candidate", caps, 2)), "candidate:fresh:hello")
  }
  for (const caps of [narrow, ...partial]) failedAt(await run(mixed, "candidate", offer("rust", caps)), "rust:hello")
  for (const caps of partial) passed(await run(mixed, "candidate", offer("candidate", [...caps, ...narrow])))
  passed(await run(mixed, "candidate", { profile: "core", ...offer("candidate", [...core, ...narrow]) }))
})

const hello = capabilities => JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
const answering = capabilities => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(capabilities))})); process.stdin.resume()`] })

test("neither partial core nor another profile opts in to text splices", async () => {
  for (const capabilities of [["list-counters@1", "compressed-list-counter-changes@1", "root-list-null-bool@1", "text-splices@1"], ...partial]) {
    const report = await textSplices("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["text-splices", "unsupported", []], report.error)
    assert.ok(!Object.hasOwn(report, "passed"))
  }
})

test("the command never passes an ineligible adapter and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "text-splices-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(core.slice(1)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "text-splices", ...args], { encoding: "utf8", cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "text-splices", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, JSON.parse(JSON.stringify(spliceVectors(7))))
    for (const args of [
      [], ["mixed", ...common], ["--adapter", "unknown", "--manifest", manifest], [...common, "--count", "2"],
      [...common, "--profile", "core"], [...common, "--seed", "-1"], [...common, "--seed", "2147483648"],
    ]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
      assert.ok(refused.stderr)
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

// Real processes, each replaying one recorded conversation and nothing else. At
// most three are open at once. A broken one exits badly at the end, or dies
// right after an answer, while others are still working.
const replay = `
  const [hello, scripts, broken, dies, delay] = JSON.parse(process.argv[1])
  let live = scripts.map((steps, i) => ({ steps, i })), at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return setTimeout(() => console.log(hello), delay)
    live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
    if (!live.length) process.exit(3)
    console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
    if (live.length === 1 && live[0].i === broken && at === dies) process.exit(5)
  }).on("close", () => { process.exitCode = !live.some(({ steps }) => steps.length === at) ? 4 : live[0].i === broken ? 1 : 0 })`
test("real processes get the same conversation, and each must survive it and exit cleanly", async () => {
  for (const writer of writers) {
    const recorded = await run(mixed, writer)
    passed(recorded)
    const live = (broken, dies, delay = 0) => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken]), dies, role === recorded.processes[broken]?.role ? 0 : delay])] }
      }
      const peers = { candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "text-splices" }
      return spliceRoute(peers, mixed, "fork", writer, writer === "rust" ? "candidate" : "rust")
    }
    assert.deepEqual(await live(), recorded.result)
    for (const [at, { role }] of recorded.processes.entries()) {
      failedAt({ result: await live(at) }, `${role}:${at === 2 ? "fresh:" : ""}exit`)
    }
    // The first process has finished left and waits while the second starts.
    const idle = requests(mixed, 0).findIndex(({ stage }) => stage === "left:1:changes") + 1
    failedAt({ result: await live(0, idle, 200) }, `${recorded.processes[0].role}:idle`)
  }
})
