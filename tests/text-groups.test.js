import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { changeBody } from "../runner/format.js"
import { validate } from "../runner/schema.js"
import { groupVectors } from "../runner/text-group-vectors.js"
import { groupRoute, textGroups } from "../runner/text-groups.js"
import { textCut, textEdit } from "../runner/text-model.js"

// What several splices in one change add to the exchange of
// tests/text-splices.test.js, which has the finer controls of carriers,
// observations, budgets and processes.
const core = ["core@1", "text@1", "changes@1", "conflicts@1"]
const narrow = ["root-text-splices@1", "root-text-groups@1"]
const offered = { core, "text-groups": narrow }
const writers = ["candidate", "rust"], profiles = Object.keys(offered)
const clone = value => JSON.parse(JSON.stringify(value))

// Framing and compression written here, not taken from the runner.
function leb(n) {
  const out = []
  for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128)
  return Buffer.from([...out, n])
}
const digest = body => createHash("sha256").update(Buffer.concat([Buffer.from([1]), leb(body.length), body])).digest()
const frame = (type, data, body) =>
  Buffer.concat([Buffer.from("856f4a83", "hex"), digest(body).subarray(0, 4), Buffer.from([type]), leb(data.length), data]).toString("hex")
const typeOf = hex => parseInt(hex.slice(16, 18), 16)
function expand(hex) {
  const all = Buffer.from(hex, "hex")
  let at = 9
  while (all[at] > 127) at++
  const body = typeOf(hex) === 2 ? inflateRawSync(all.subarray(at + 1)) : all.subarray(at + 1)
  assert.equal(frame(typeOf(hex), all.subarray(at + 1), body), hex)
  return body
}
const canonical = hex => frame(1, expand(hex), expand(hex))
const packed = hex => frame(2, deflateRawSync(expand(hex)), expand(hex))
const threshold = hex => hex.length > 512 ? packed(hex) : hex
// Each empty stored block changes nothing, so no two processes export the same bytes.
const distinct = (hex, { at }) =>
  frame(2, Buffer.concat([...Array(at + 1).fill(Buffer.from([0, 0, 0, 255, 255])), deflateRawSync(expand(hex))]), expand(hex))

const bytes = history => history.map(tx => tx.bytes)
const same = (a, b) => bytes(a).join() === bytes(b).join()
const maxOp = history => Math.max(0, ...history.map(tx => tx.start + tx.ops.length - 1))
const merge = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
function tips(history) {
  const named = new Set(history.flatMap(tx => tx.deps))
  return history.map(tx => tx.hash).filter(hash => !named.has(hash)).sort()
}
const textOf = history => Object.values(textCut(history).observation.state)[0].text

// Rows of one new change. A number stands for the row at that index, so that a
// faulty writer can drop or move rows and still give every one an ID.
function append(history, actor, rows, { seq = history.filter(tx => tx.actor === actor).length + 1, start = maxOp(history) + 1, deps = tips(history), ...extra } = {}) {
  const id = ref => typeof ref === "number" ? `${start + ref}@${actor}` : ref
  const ops = rows.map(({ elem, ...row }, i) => ({ id: id(i), object: history[0].ops[0].id, ...row, elem: id(elem), pred: row.action === "del" ? [id(elem)] : [] }))
  const others = [...new Set(ops.flatMap(op => [op.object, op.elem]).filter(id => id !== "_head").map(id => id.split("@")[1]))].filter(a => a !== actor).sort()
  const ref = id => id === "_head" ? [null, 0] : [[actor, ...others].indexOf(id.split("@")[1]), Number(id.split("@")[0])]
  const body = changeBody(ops.map(op => {
    const row = { obj: ref(op.object), elem: ref(op.elem), links: op.pred.map(ref) }, raw = Buffer.from(op.value?.str ?? "")
    return op.action === "del" ? { ...row, action: 3, meta: 0 } : { ...row, insert: true, action: 1, meta: raw.length * 16 + 6, value: raw.toString("hex") }
  }), { actor, seq, start, deps, others, ...extra })
  return [...history, { actor, seq, start, deps, ops, hash: digest(body).toString("hex"), bytes: frame(1, body, body) }]
}
// Regroup single edits, without the runner's model of a group. They number the
// same operations, and only their changes are replaced by one.
const singles = (history, actor, group) => group.reduce((all, edit) => textEdit(all, actor, edit), history)
function rowsOf(history, actor, group) {
  const start = maxOp(history) + 1, own = Array.from({ length: 512 }, (_, i) => `${start + i}@${actor}`)
  return singles(history, actor, group).slice(history.length).flatMap(tx => tx.ops)
    .map(({ action, elem, value }) => ({ action, elem: own.includes(elem) ? own.indexOf(elem) : elem, ...(value && { value }) }))
}
function write(history, actor, group) {
  const rows = rowsOf(history, actor, group)
  return rows.length ? append(history, actor, rows) : history
}

// Vectors worked by hand. Letters of a base are numbered from 2 by aa.
const splice = (index, count, insert) => [index, count, insert]
function vector(id, key, text, steps, actors = {}) {
  const on = group => group.map(edit => ["splice", [key], ...edit]), { left, right, ...single } = steps
  const base = textEdit([], "aa", ["put", [key], { text }])
  return { id, ...actors, base, input: base.map(tx => threshold(tx.bytes)), left: left.map(on), right: right.map(on),
    ...Object.fromEntries(Object.entries(single).map(([label, group]) => [label, on(group)])) }
}

// Letters hang from one that was typed and erased in the same group. last shows
// nothing, and fresh counts from there. Positions are scalars of the text so far.
const erased = vector("erased", "a/~", "[]", {
  left: [[splice(1, 0, "ab"), splice(1, 1, "")]], right: [[splice(1, 0, ""), splice(1, 0, "B")]],
  next: [splice(3, 0, "!"), splice(1, 1, ""), splice(1, 0, "C")], late: [splice(2, 0, "x"), splice(2, 1, "y")],
  last: [splice(6, 0, "Z"), splice(6, 1, "")], fresh: [splice(1, 4, "\u{1f4a1}"), splice(2, 0, "e"), splice(3, 0, "\u0301")],
})
// Three groups without effect, two of them with two heads before them.
const quiet = vector("quiet", "t", "xy", {
  left: [[splice(0, 0, ""), splice(2, 0, "")], [splice(1, 0, "p"), splice(1, 1, "")]], right: [[splice(1, 0, "Q"), splice(1, 0, "")]],
  next: [splice(3, 0, ""), splice(0, 0, "")], late: [splice(0, 0, ""), splice(1, 0, "")], last: [splice(3, 0, ""), splice(3, 0, "")],
  fresh: [splice(1, 0, "R"), splice(1, 1, "S")],
})
// Deletions from right to left, typing after a deletion and inside a run typed
// just before. That change is long enough to be compressed.
const e = n => "\u00e9".repeat(n)
const order = vector("order", "\ufeffk", "abcdef", {
  left: [[splice(2, 1, ""), splice(1, 1, "")]], right: [[splice(3, 1, ""), splice(3, 0, "D")]],
  next: [splice(1, 0, e(130)), splice(2, 0, "n")], late: [splice(0, 0, "XY"), splice(4, 1, "Z")],
  last: [splice(0, 3, ""), splice(0, 1, ""), splice(0, 1, "N")], fresh: [splice(1, 129, ""), splice(0, 0, ""), splice(4, 1, "!")],
}, { leftActor: "bb00", rightActor: "bb" })
const own = [erased, quiet, order], scheduled = groupVectors(42), all = [...own, ...scheduled]
const named = id => all.find(v => v.id === id) ?? assert.fail("no vector " + id)
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]

// Each process's history at each step, derived here rather than taken from a route.
const plans = new Map()
function plan(v) {
  if (plans.has(v)) return plans.get(v)
  const [aa, bb] = actorsOf(v), end = steps => steps.at(-1).history
  const author = (label, from, actor, groups) => groups.reduce((steps, group, i) => {
    const before = steps.at(-1)?.history ?? from
    return [...steps, { stage: `${label}:${i}`, group, before, history: write(before, actor, group) }]
  }, [])
  const receive = (stage, before, other) => [{ stage, before, history: merge(before, other) }]
  const base = receive("base", [], v.base), left = author("left", v.base, aa, v.left), right = author("right", v.base, bb, v.right)
  const joined = receive("joined", end(left), end(right)), next = author("next", end(joined), aa, [v.next])
  const late = author("late", end(right), bb, [v.late]), met = receive("joined", end(late), end(next)), last = author("last", end(met), bb, [v.last])
  const seenLate = receive("late", end(next), end(late)), seenLast = receive("last", end(seenLate), end(last))
  const fresh = author("fresh:fresh", end(last), aa, [v.fresh])
  plans.set(v, [
    [base, left, joined, next, seenLate, seenLast, receive("return", end(seenLast), end(fresh))].flat(),
    [base, right, late, met, last, receive("return", end(last), end(fresh))].flat(),
    [receive("fresh:base", [], end(last)), fresh].flat(),
  ])
  return plans.get(v)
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
    const { stage, group, before, history } = step
    if (group) {
      add("edit", stage + ":edit", step)
      add("delta", stage + ":delta", step)
    } else if (history.length > before.length) add("apply", stage.endsWith("base") ? fresh + "import" : stage + ":apply", step)
    add("inspect", stage + ":inspect", step)
    add("changes", stage + ":changes", step)
  }
  return list
}
const asked = v => [0, 1, 2].flatMap(at => requests(v, at))
const effective = ({ before, history }) => history.length > before.length

// Live synthetic processes, which share only what one exported and the route
// delivered. Faults replace a reply (inject) or the changes made of a group
// (author). The candidate's first wrong delta is noted.
async function run(v, writer, { profile = "text-groups", pack = threshold, inject = () => {}, author = () => {}, offers = () => {} } = {}) {
  const processes = [], known = new Map(v.base.map(tx => [tx.bytes, tx])), seen = {}
  async function session(role, visit) {
    const counts = {}, process = { role, at: processes.length, calls: [], reads: [], exports: {}, deliveries: [] }
    processes.push(process)
    let history, before
    await visit({ capabilities: offers(role, process.at) ?? (role === "rust" ? core : offered[profile]), call: async request => {
      const { op, doc, since, data } = request
      let reply = null, name = op
      validate("request", request)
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
        before = history
        const honest = write(before, process.actor, request.do)
        history = (role === "candidate" && author(before, process, request.do)) || honest
        if (!same(history, honest)) seen.wrong ??= { at: process.at, call: `delta ${(counts.delta ?? 0) + 1}`, before, history, honest }
        for (const tx of history.slice(before.length)) known.set(tx.bytes, tx)
      } else if (op === "inspect") {
        reply = textCut(history).observation
        process.reads.push(textOf(history))
      } else if (op === "changes") {
        if (since.length) {
          assert.deepEqual(since, tips(before))
          name = "delta"
        }
        reply = history.slice(since.length ? before.length : 0).map(tx => pack(tx.bytes, process))
      } else assert.equal(op, "reset")
      counts[name] = (counts[name] ?? 0) + 1
      const call = `${name} ${counts[name]}`
      reply = inject({ role, at: process.at, call, op, data, reply, history }) ?? clone(reply)
      if (op === "changes") process.exports[call] = reply
      process.calls.push([request, reply])
      return reply
    } })
  }
  const result = await groupRoute({ candidate: "candidate", rust: "rust", profile }, v, "fork", writer, writer === "rust" ? "candidate" : "rust", session)
  return { processes, result, known, wrong: seen.wrong }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], `${r.id}: ${r.error}`)
// Which role writes, so that the candidate is the process at an index.
const writerFor = at => at === 1 ? "rust" : "candidate"
const on = (at, call, f) => p => p.at === at && p.call === call ? f(p) : undefined
const delivered = ({ processes }) => processes.flatMap(p => p.deliveries.flat())

test("the schedule has every named group within the request limit, on real carriers", () => {
  const ids = scheduled.map(v => v.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(clone(groupVectors(42)), clone(scheduled))
  for (const id of ["direct-y", "replace-x", "erase-x", "own-survivor", "reverse-delete", "concurrent-delete", "live-positions", "all-empty", "delete-type", "inside-run"]) {
    assert.ok(ids.includes(id), id)
  }
  const several = new Set()
  for (const v of scheduled) {
    assert.deepEqual(v.input.map(canonical), bytes(v.base), v.id)
    for (const [at, steps] of plan(v).entries()) for (const { group, ...step } of steps.filter(step => step.group)) {
      validate("request", { op: "edit", doc: "a", do: group })
      assert.ok(group.length >= 1 && group.length <= 16 && group.every(([action]) => action === "splice"), v.id)
      if (group.length > 1 && effective(step)) several.add(at)
    }
  }
  // Both sides write groups, and so does the resumed writer.
  assert.deepEqual([...several].sort(), [0, 1, 2])
})

// Worked by hand: what each process shows, and every change as its insertions,
// each with the slot it follows, and its deletions.
for (const [v, shown, changes] of [
  [erased, [
    ["[]", "[b]", "[Bb]", "[Cb!]", "[Cyb!]", "[Cyb!]", "[\u{1f4a1}e\u0301]"],
    ["[]", "[B]", "[By]", "[Cyb!]", "[Cyb!]", "[\u{1f4a1}e\u0301]"],
    ["[Cyb!]", "[\u{1f4a1}e\u0301]"],
  ], {
    left: [["2@aa a", "4@bb b", "-4@bb"]], right: [["2@aa B"]], next: [["5@bb !", "-4@bc", "2@aa C"]], late: [["4@bc x", "4@bc y", "-5@bc"]],
    last: [["3@aa Z", "-10@bc"]], fresh: [["2@aa \u{1f4a1}", "-9@bb", "-6@bc", "-5@bb", "-7@bb", "12@bb e", "17@bb \u0301"]],
  }],
  [quiet, [
    ["xy", "xy", "xy", "xQy", "xQy", "xQy", "xQy", "xSQy"], ["xy", "xQy", "xQy", "xQy", "xQy", "xSQy"], ["xQy", "xSQy"],
  ], { left: [["2@aa p", "-4@bb"]], right: [["2@aa Q"]], next: [], late: [], last: [], fresh: [["2@aa R", "2@aa S", "-6@bb"]] }],
  [order, [
    ["abcdef", "adef", "aDef", `a\u00e9n${e(129)}Def`, `XYa\u00e9n${e(129)}ZDef`, `N${e(129)}ZDef`, "NZDe!"],
    ["abcdef", "abcDef", "XYabZDef", `XYa\u00e9n${e(129)}ZDef`, `N${e(129)}ZDef`, "NZDe!"],
    [`N${e(129)}ZDef`, "NZDe!"],
  ], {
    left: [["-4@aa", "-3@aa"]], right: [["-5@aa", "4@aa D"]],
    next: [["2@aa \u00e9", ...Array.from({ length: 129 }, (_, i) => `${i + 10}@bb00 \u00e9`), "10@bb00 n"]],
    late: [["_head X", "10@bb Y", "3@aa Z", "-4@aa"]], last: [["-10@bb", "-11@bb", "-2@aa", "-10@bb00", "_head N", "-140@bb00"]],
    fresh: [[...Array.from({ length: 129 }, (_, i) => `-${i + 11}@bb00`), "6@aa !", "-7@aa"]],
  }],
]) test(`hand-worked groups and what they show: ${v.id}`, async () => {
  for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile })
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads), shown)
    for (const [label, expected] of Object.entries(changes)) {
      const spelled = ({ action, elem, value }) => action === "del" ? "-" + elem : `${elem} ${value.str}`
      assert.deepEqual(route.result[label].map(hex => route.known.get(canonical(hex)).ops.map(spelled)), expected, label)
    }
  }
})

test("both roles and profiles ask for whole groups, and every delivery is exactly what was exported", async () => {
  for (const v of all) for (const writer of writers) for (const profile of profiles) for (const pack of [distinct, threshold]) {
    const route = await run(v, writer, { profile, pack }), { processes: [a, b, c], processes, result: r } = route
    passed(route)
    const reader = writer === "rust" ? "candidate" : "rust", [aa, bb] = actorsOf(v)
    assert.deepEqual([r.id, r.writer, r.reader], [v.id, writer, reader])
    assert.deepEqual(processes.map(p => [p.role, p.actor]), [[writer, aa], [reader, bb], [writer, aa]])
    for (const [at, { calls }] of processes.entries()) {
      // One request for each group, even if it has no effect.
      assert.deepEqual(calls.filter(([q]) => q.op === "edit").map(([q]) => q.do), [[...v.left, v.next], [...v.right, v.late, v.last], [v.fresh]][at])
      assert.deepEqual(calls.map(([q]) => q.op === "changes" && q.since.length ? "delta" : q.op), requests(v, at).map(({ call }) => call.split(" ")[0]))
    }
    const deltas = (p, from, to) => Object.entries(p.exports).filter(([call]) => call.startsWith("delta")).slice(from, to).flatMap(([, list]) => list)
    const left = deltas(a, 0, v.left.length), next = deltas(a, v.left.length), fresh = deltas(c, 0)
    const right = deltas(b, 0, v.right.length), late = deltas(b, v.right.length, v.right.length + 1), last = deltas(b, v.right.length + 1)
    const sent = (...batches) => batches.filter(batch => batch.length)
    assert.deepEqual(a.deliveries, sent(v.input, right, late, last, fresh))
    assert.deepEqual(b.deliveries, sent(v.input, [...left, ...next], fresh))
    assert.deepEqual(c.deliveries, [b.exports[requests(v, 1).find(({ stage }) => stage === "last:0:changes").call]])
    assert.equal(c.deliveries[0], r.handover)
    assert.deepEqual([r.left, r.right, r.next, r.late, r.last, r.fresh], [left, right, next, late, last, fresh])
  }
})

test("the resumed writer continues after every operation of the groups it was handed", async () => {
  for (const writer of writers) {
    const { result, known } = await run(erased, writer), [tx] = result.fresh.map(hex => known.get(canonical(hex)))
    assert.deepEqual([tx.actor, tx.seq, tx.start, tx.deps], ["bb", 3, 12, [known.get(canonical(result.last[0])).hash]])
    const two = await run(quiet, writer), [merging] = two.result.fresh.map(hex => two.known.get(canonical(hex)))
    assert.deepEqual([merging.seq, merging.start, merging.deps.length], [2, 6, 2])
  }
})

// Faulty writers. Each rule turns honest rows into those of another intact change.
const isOwn = elem => typeof elem === "number"
function keep(rows, filter) {
  const kept = rows.map((_, i) => i).filter(i => filter(rows[i], i))
  return kept.map(i => ({ ...rows[i], elem: isOwn(rows[i].elem) ? kept.indexOf(rows[i].elem) : rows[i].elem }))
}
function reorder(rows, places) {
  return places.map(i => ({ ...rows[i], elem: isOwn(rows[i].elem) ? places.indexOf(rows[i].elem) : rows[i].elem }))
}
const erasedRows = rows => new Set(rows.filter(row => row.action === "del" && isOwn(row.elem)).map(row => row.elem))
// Hang what follows an erased letter from the nearest one before it that stays.
function hoist(rows) {
  const gone = erasedRows(rows), up = elem => gone.has(elem) ? up(rows[elem].elem) : elem
  return rows.map(row => row.action === "insert" ? { ...row, elem: up(row.elem) } : row)
}
const counterOf = id => Number(id.split("@")[0])
const rules = {
  "insertions are written before deletions": rows => reorder(rows, [...rows.keys()].sort((a, b) => (rows[a].action === "del") - (rows[b].action === "del") || a - b)),
  "deletions are sorted": rows => {
    const places = rows.flatMap(({ action, elem }, i) => action === "del" && !isOwn(elem) ? [i] : [])
    const sorted = places.map(i => rows[i]).sort((a, b) => counterOf(a.elem) - counterOf(b.elem))
    return rows.map((row, i) => places.includes(i) ? sorted[places.indexOf(i)] : row)
  },
  "erased letters leave no trace": rows => keep(hoist(rows), (row, i) => !erasedRows(rows).has(i) && !(row.action === "del" && isOwn(row.elem))),
  "what follows an erased letter moves up": hoist,
  "a letter typed in the group is not deleted": rows => keep(rows, row => !(row.action === "del" && isOwn(row.elem))),
}
const ruled = rule => (history, { actor }, group) => {
  const rows = rules[rule](rowsOf(history, actor, group))
  return rows.length ? append(history, actor, rows) : history
}
// The smallest single splice that gives the same text.
function net(history, { actor }, group) {
  const before = [...textOf(history)], after = [...textOf(singles(history, actor, group))]
  let from = 0, tail = 0
  while (from < Math.min(before.length, after.length) && before[from] === after[from]) from++
  while (tail < Math.min(before.length, after.length) - from && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  return write(history, actor, [["splice", group[0][1], from, before.length - tail - from, after.slice(from, after.length - tail).join("")]])
}
// Every position names the text before the group, as far as it has one.
function frozen(history, { actor }, group) {
  const length = [...textOf(history)].length, done = []
  return write(history, actor, group.map(([action, path, index, count, insert]) => {
    const from = Math.min(index, length), to = Math.min(index + count, length)
    const shift = at => done.reduce((n, edit) => edit.from < at || edit.from === at && edit.to === at ? n + edit.size - (Math.min(edit.to, at) - edit.from) : n, at)
    const edit = [action, path, shift(from), Math.max(0, shift(to) - shift(from)), insert]
    done.push({ from, to, size: [...insert].length })
    return edit
  }))
}
// Positions of the later splices count code units.
const units = (history, { actor }, group) => {
  let staged = history
  return write(history, actor, group.map(([action, path, index, count, insert], i) => {
    const text = textOf(staged), at = n => i ? [...text.slice(0, n)].length : n
    const edit = [action, path, at(index), at(index + count) - at(index), insert]
    staged = textEdit(staged, actor, edit)
    return edit
  }))
}
// A writer that keeps count itself, and counts wrongly after each of its groups.
const counting = count => (history, process, group) => {
  const rows = rowsOf(history, process.actor, group), seq = history.filter(tx => tx.actor === process.actor).length + 1, start = maxOp(history) + 1
  const spent = process.spent ??= { seq: 0, start: 0 }
  const change = rows.length ? append(history, process.actor, rows, { seq: seq + spent.seq, start: start + spent.start }) : history
  count(spent, rows, group)
  return change
}
const last = (history, actor) => history.findLast(tx => tx.actor === actor)

// Where each must fail, hand-worked vectors first, and at left:0 unless another
// stage is named. The path tells a wrong number of changes from one wrong change.
const wrongWriters = {
  "each splice is a change": [(history, { actor }, group) => singles(history, actor, group), "length", ["erased", "quiet left:1", "order", "replace-x", "erase-x", "own-survivor", "reverse-delete", "concurrent-delete", "live-positions", "delete-type", "inside-run"]],
  "only the net result is written": [net, null, ["erased", "order", "order right:0", "replace-x", "erase-x", "own-survivor", "delete-type", "net-nothing", "disjoint"]],
  "positions are of the text before the group": [frozen, null, ["erased", "order next:0", "live-positions"]],
  "later positions count code units": [units, "0", ["erased fresh:fresh:0", "scalars"]],
  "insertions are written before deletions": [ruled("insertions are written before deletions"), "0", ["erased next:0", "order right:0", "order fresh:fresh:0", "delete-type"]],
  "deletions are sorted": [ruled("deletions are sorted"), "0", ["order", "reverse-delete"]],
  "erased letters leave no trace": [ruled("erased letters leave no trace"), null, ["erased", "quiet left:1", "replace-x", "erase-x", "own-survivor", "net-nothing"]],
  "what follows an erased letter moves up": [ruled("what follows an erased letter moves up"), "0", ["erased", "own-survivor"]],
  "a letter typed in the group is not deleted": [ruled("a letter typed in the group is not deleted"), "0", ["erased", "quiet left:1", "replace-x", "erase-x", "own-survivor"]],
  "only the first splice is written": [(history, { actor }, [first]) => write(history, actor, [first]), null, ["erased", "order", "replace-x", "delete-type"]],
  "the last splice is lost": [(history, { actor }, group) => write(history, actor, group.slice(0, -1)), null, ["erased", "order", "replace-x", "delete-type"]],
  "a group without effect is a change": [(history, { actor }, group) => append(history, actor, rowsOf(history, actor, group)), "length", ["quiet", "all-empty", "two-heads"]],
  "a group without effect spends a sequence number": [counting((spent, rows) => { spent.seq += !rows.length }), "0", ["quiet left:1", "all-empty left:1", "two-heads left:1"]],
  "a group without effect spends a counter": [counting((spent, rows) => { spent.start += !rows.length }), "0", ["quiet left:1", "all-empty left:1", "two-heads left:1"]],
  "each splice spends a sequence number": [counting((spent, rows, group) => { spent.seq += rows.length && group.length - 1 }), "0", ["erased next:0", "order next:0"]],
  "counters continue after the first operation of a group": [(history, { actor }, group) => {
    const rows = rowsOf(history, actor, group), before = last(history, actor)
    return rows.length ? append(history, actor, rows, before && { start: before.start + 1 }) : history
  }, "0", ["erased next:0", "quiet fresh:fresh:0", "order next:0", "erase-x next:0", "net-nothing left:1"]],
  "a group depends on its author's last change alone": [(history, { actor }, group) => {
    const rows = rowsOf(history, actor, group), before = last(history, actor)
    return rows.length ? append(history, actor, rows, before && { deps: [before.hash] }) : history
  }, "0", ["erased next:0", "quiet fresh:fresh:0"]],
  "a group is dated": [(history, { actor }, group) => {
    const rows = rowsOf(history, actor, group)
    return rows.length ? append(history, actor, rows, { time: 1 }) : history
  }, "0", ["erased", "quiet left:1"]],
}
for (const [name, [author, path, where]] of Object.entries(wrongWriters)) test(`reject a writer if ${name}`, async () => {
  const stages = where.map(place => place.split(" ")).map(([id, label = "left:0"]) => [named(id).id, label])
  for (const v of all) for (const writer of writers) for (const profile of profiles) {
    // Of the stages named here, those that belong to the candidate in this role.
    const expected = stages.filter(([id, label]) => id === v.id && writer === (/^(right|late|last)/.test(label) ? "rust" : "candidate")).map(([, label]) => label)
    const route = await run(v, writer, { profile, author }), { wrong, processes, result } = route
    if (!wrong) {
      passed(route)
      assert.deepEqual(expected, [], `${v.id} does not tell`)
      continue
    }
    // The first wrong change fails at once. It is not passed on, nor is anything
    // else asked of its author.
    const list = requests(v, wrong.at), index = list.findIndex(({ call }) => call === wrong.call)
    failedAt(route, "candidate:" + list[index].stage)
    const wrote = wrong.history.length - wrong.before.length, one = wrong.honest.length - wrong.before.length
    assert.ok(result.error.startsWith("difference at $/delta/" + (wrote === one ? "0" : "length")), result.error)
    if (path) assert.ok(result.error.startsWith("difference at $/delta/" + path), result.error)
    assert.equal(processes[wrong.at].calls.length, index + 1)
    assert.ok(delivered(route).every(hex => !processes[wrong.at].exports[wrong.call].includes(hex)))
    if (expected.length) assert.equal(result.stage, `candidate:${expected[0]}:delta`)
  }
})

test("the faults that hide in the local text are caught by the change alone", () => {
  const hidden = (id, rule) => {
    const v = named(id), { before, group, history } = plan(v)[0].find(step => step.group && effective(step)), [actor] = actorsOf(v)
    const wrong = ruled(rule)(before, { actor }, group)
    assert.ok(!same(wrong, history))
    assert.equal(textOf(wrong), textOf(history))
  }
  hidden("reverse-delete", "deletions are sorted")
  hidden("delete-type", "insertions are written before deletions")
  hidden("replace-x", "erased letters leave no trace")
  hidden("own-survivor", "what follows an erased letter moves up")
})

// Faulty readers, which refuse a change that they should accept.
for (const [name, refuses, places] of [
  ["judges it by what the reader shows", ({ ops }, before) => ops.some(({ elem }) => before.some(tx => tx.ops.some(op => op.action === "del" && op.elem === elem))),
    [["concurrent-delete", "candidate", "joined:apply"], ["concurrent-delete", "rust", "joined:apply"]]],
  ["accepts only what one splice can write", ({ actor, start, deps, ops }) => deps.length && ops.some(({ action, elem }, i) => i && (action === "insert"
    ? elem !== `${start + i - 1}@${actor}` : elem.endsWith("@" + actor) && counterOf(elem) >= start)), [["own-survivor", "rust", "joined:apply"], ["inside-run", "rust", "joined:apply"]]],
  ["limits its operations to what it may request", ({ deps, ops }) => deps.length && ops.length > 16, [["long-input", "candidate", "import"], ["long-input", "rust", "import"]]],
]) test(`reject a reader that ${name}`, async () => {
  for (const [id, writer, stage] of places) failedAt(await run(named(id), writer, { inject: ({ role, op, data, history }) => {
    if (role !== "candidate" || op !== "apply") return
    const count = history.length - data.length
    if (history.slice(count).some((tx, i) => refuses(tx, history.slice(0, count + i)))) throw Object.assign(Error("apply: request rejected"), { status: "failed" })
  } }), "candidate:" + stage)
})

// The delta is right, but another view of the document is not.
test("reject a document that shows the middle of a group, or exports its parts", async () => {
  for (const v of own) for (const { at, stage, before, group, history } of asked(v).filter(x => x.call.startsWith("edit") && effective(x))) {
    const actor = actorsOf(v)[at === 1 ? 1 : 0], find = name => asked(v).find(x => x.at === at && x.stage === stage.replace(/edit$/, name))
    const views = [before, singles(before, actor, group), ...group.map((_, i) => write(before, actor, group.slice(0, i)))].filter(view => !same(view, history))
    assert.ok(views.length >= 2 || group.length === 1)
    for (const view of views) {
      const inspect = find("inspect"), changes = find("changes")
      failedAt(await run(v, writerFor(at), { inject: on(at, inspect.call, () => textCut(view).observation) }), "candidate:" + inspect.stage)
      const route = await run(v, writerFor(at), { inject: on(at, changes.call, () => bytes(view)) })
      failedAt(route, "candidate:" + changes.stage)
      assert.match(route.result.error, /^difference at \$\/changes/)
    }
  }
})

test("reject a group without effect that leaves a trace", async () => {
  for (const label of ["left:0", "next:0", "late:0", "last:0"]) {
    const find = name => asked(quiet).find(({ stage }) => stage === `${label}:${name}`), { at, call, before, history } = find("delta")
    assert.equal(before, history)
    const more = append(history, actorsOf(quiet)[at === 1 ? 1 : 0], []), stray = more.at(-1).bytes
    for (const wrong of [stray, packed(stray), history.at(-1).bytes]) {
      const route = await run(quiet, writerFor(at), { inject: on(at, call, () => [wrong]) })
      failedAt(route, `candidate:${label}:delta`)
      assert.match(route.result.error, /\$\/delta\/length/)
    }
    failedAt(await run(quiet, writerFor(at), { inject: on(at, find("inspect").call, () => textCut(more).observation) }), `candidate:${label}:inspect`)
    failedAt(await run(quiet, writerFor(at), { inject: on(at, find("changes").call, p => [...p.reply, stray]) }), `candidate:${label}:changes`)
  }
})

test("a missing, extra or damaged change is not passed on, and a fault is blamed on its role", async () => {
  for (const { at, call, stage } of asked(erased).filter(x => x.call.startsWith("changes") || x.call.startsWith("delta") && effective(x))) {
    for (const mutate of [() => [], list => list.slice(0, -1), list => [...list, packed(list.at(-1))], list => list.with(-1, list.at(-1).slice(0, -2)),
      list => list.with(-1, list.at(-1) + "00"), list => list.with(-1, list.at(-1).slice(0, 8) + "00000000" + list.at(-1).slice(16))]) for (const writer of writers) {
      let wrong
      const route = await run(erased, writer, { inject: on(at, call, p => wrong = mutate(p.reply)) })
      failedAt(route, `${writerFor(at) === writer ? "candidate" : "rust"}:${stage}`)
      assert.ok(route.processes.flatMap(p => p.deliveries).every(data => data !== wrong))
      assert.equal(route.processes[at].calls.at(-1)[1], wrong)
    }
  }
})

test("a refused group fails, a broken peer does not, and a group gets one null", async () => {
  for (const { at, call, stage, group } of asked(erased).filter(x => x.call.startsWith("edit"))) {
    for (const [properties, status] of [[{ status: "failed" }, "failed"], [{}, "infrastructure-error"]]) {
      failedAt(await run(erased, writerFor(at), { inject: on(at, call, () => { throw Object.assign(Error("edit: request rejected"), properties) }) }), "candidate:" + stage, status)
    }
    for (const reply of [[], group.map(() => null)]) failedAt(await run(erased, writerFor(at), { inject: on(at, call, () => reply) }), "candidate:" + stage)
  }
})

const without = list => list.map(c => list.filter(x => x !== c)), partial = without(core)
const ineligible = [[], ...without(narrow), ...partial, ["root-text-splices@1", "root-text-groups@2"], ["root-text-groups@1", "root-text-mark-splices@1"], [...core.slice(1), "root-text-groups@1"]]
test("each process must offer the profile that was scheduled", async () => {
  const offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const caps of [core, ...ineligible]) {
    for (const writer of writers) failedAt(await run(erased, writer, offer("candidate", caps)), "candidate:hello")
    // The same product can answer differently when it is opened again.
    failedAt(await run(erased, "candidate", offer("candidate", caps, 2)), "candidate:fresh:hello")
  }
  for (const caps of [narrow, ...ineligible]) {
    failedAt(await run(erased, "candidate", offer("rust", caps)), "rust:hello")
    failedAt(await run(erased, "candidate", { profile: "core", ...offer("candidate", caps) }), "candidate:hello")
  }
  for (const caps of partial) passed(await run(erased, "candidate", offer("candidate", [...caps, ...narrow])))
  for (const more of [narrow, ...without(narrow)]) passed(await run(erased, "candidate", { profile: "core", ...offer("candidate", [...core, ...more]) }))
})

const hello = (capabilities, version = "1") => JSON.stringify({ ok: { protocol: 2, version, capabilities } })
const answering = (...args) => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(...args))})); process.stdin.resume()`] })
test("an incomplete profile is unsupported and passes nothing", async () => {
  for (const capabilities of ineligible) {
    const report = await textGroups("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["text-groups", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await textGroups("control", answering(narrow, "2"), 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
})

test("the command never passes a writer of single splices and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "text-groups-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 1)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "text-groups", ...args], { encoding: "utf8", maxBuffer: 2 ** 26, cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "text-groups", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, clone(groupVectors(7)))
    assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex"))
    for (const args of [[], ["erased", ...common], [...common, "--count", "2"], [...common, "--seed", "-1"]]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
      assert.ok(refused.stderr)
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

// Real processes, each replaying one recorded conversation and nothing else. One
// may give another raw answer to the request at an index.
const replay = `
  const [hello, scripts, broken, index, raw] = JSON.parse(process.argv[1])
  let live = scripts.map((steps, i) => ({ steps, i })), at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return console.log(hello)
    live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
    if (!live.length) process.exit(3)
    if (live[0].i === broken && at === index) return process.stdout.write(raw)
    console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
  }).on("close", () => { process.exitCode = live.some(({ steps }) => steps.length === at) ? 0 : 4 })`
test("real processes get the same conversation, and a malformed reply to a group fails where it is given", async () => {
  for (const writer of writers) {
    const recorded = await run(erased, writer)
    passed(recorded)
    const live = (broken, index, raw) => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken]), index, raw])] }
      }
      return groupRoute({ candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "text-groups" }, erased, "fork", writer, writer === "rust" ? "candidate" : "rust")
    }
    assert.deepEqual(await live(), recorded.result)
    const line = ok => JSON.stringify({ ok }) + "\n"
    for (const [at, label] of [[0, "left:0"], [1, "last:0"]]) {
      const list = requests(erased, at), [edit, delta] = ["edit", "delta"].map(name => list.findIndex(({ stage }) => stage === `${label}:${name}`))
      const good = recorded.processes[at].calls[delta][1]
      for (const [index, raw, reason] of [
        // One reply for each splice rather than one for the group.
        [edit, line(null) + line(null), /extra stdout/], [edit, line([null, null]), /invalid reply/], [edit, "null\n", /invalid reply/],
        [edit, '{"error":"out of range"}\n', /request rejected/],
        [delta, line(null), /invalid reply/], [delta, line(good[0]), /invalid reply/], [delta, line([good]), /invalid reply/], [delta, line([null]), /invalid reply/],
      ]) {
        const result = await live(at, index + 1, raw)
        failedAt({ result }, `${recorded.processes[at].role}:${list[index].stage}`)
        assert.match(result.error, reason)
      }
    }
  }
})
