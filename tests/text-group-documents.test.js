import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { changeBody, inspectFile } from "../runner/format.js"
import { validate } from "../runner/schema.js"
import { groupDocumentRoute, textGroupDocuments } from "../runner/text-group-documents.js"
import { groupDocumentVectors } from "../runner/text-group-document-vectors.js"
import { groupVectors } from "../runner/text-group-vectors.js"

// What is new when authors of grouped splices resume from files. A file has no
// row for a deletion, so a change that begins or ends with one, or that erases
// its own letter, must be put together again from successors. tests/text-groups.test.js
// has the finer controls of groups, tests/text-documents.test.js those of files.
const core = ["core@1", "binary@1", "text@1", "changes@1", "conflicts@1"]
const narrow = ["splices", "groups", "documents", "group-documents"].map(c => `root-text-${c}@1`)
const offered = { core, "text-group-documents": narrow }, profiles = Object.keys(offered)
const files = ["base", "right", "joined", "next", "last", "fresh"]
const labels = ["prepare", "left", "right", "late", "join", "next", "merge", "fresh", "return"]
// The process that saves each file, and those that belong to the reader.
const savedBy = [0, 2, 4, 5, 6, 7], readers = [1, 2, 5, 7]
const writers = ["candidate", "rust"]
const other = role => role === "rust" ? "candidate" : "rust"
const roleAt = (at, writer) => readers.includes(at) ? other(writer) : writer
// Which role writes, so that the candidate is the process at an index.
const writerFor = at => readers.includes(at) ? "rust" : "candidate"
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]
const clone = value => JSON.parse(JSON.stringify(value))

// Framing, compression and columns written here, not taken from the runner.
const cat = (...parts) => Buffer.concat(parts.map(p => Buffer.from(p)))
function leb(n) {
  const out = []
  for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128)
  return Buffer.from([...out, n])
}
function sleb(n) {
  const out = []
  for (; n < -64 || n > 63; n >>= 7) out.push(n & 127 | 128)
  return Buffer.from([...out, n & 127])
}
const sized = data => cat(leb(data.length), data)
const digest = (type, data) => createHash("sha256").update(cat([type], sized(data))).digest()
const frame = (type, data, body = data) =>
  cat(Buffer.from("856f4a83", "hex"), digest(type && 1, body).subarray(0, 4), [type], sized(data)).toString("hex")
const typeOf = hex => parseInt(hex.slice(16, 18), 16)
function expand(hex) {
  const all = Buffer.from(hex, "hex")
  let at = 9
  while (all[at] > 127) at++
  const data = all.subarray(at + 1), body = typeOf(hex) === 2 ? inflateRawSync(data) : data
  assert.equal(frame(typeOf(hex), data, body), hex)
  return body
}
const canonical = hex => frame(1, expand(hex))
// Empty stored blocks before the rest add five bytes each and change nothing, so
// no two processes need export the same change, or save the same file.
const padded = (data, n) => cat(...Array(n).fill([0, 0, 0, 255, 255]), deflateRawSync(data))
const packed = (hex, n = 0) => frame(2, padded(expand(hex), n), expand(hex))
const distinct = (hex, at) => packed(hex, at + 1)
const threshold = hex => hex.length > 512 ? packed(hex) : hex
const large = (table, spec, data) => data.length >= 256 ? deflateRawSync(data) : undefined
const marked = (table, spec, data, at) => table === "changes" && spec === 3 ? padded(data, at + 1) : large(table, spec, data)

const counter = id => Number(id.split("@")[0]), actorOf = id => id.split("@")[1]
const order = (a, b) => counter(a.id) - counter(b.id) || (actorOf(a.id) < actorOf(b.id) ? -1 : actorOf(a.id) > actorOf(b.id) ? 1 : 0)
const end = tx => tx.start + tx.ops.length - 1, maxOp = history => Math.max(0, ...history.map(end))
function tips(history) {
  const named = new Set(history.flatMap(tx => tx.deps))
  return history.map(tx => tx.hash).filter(hash => !named.has(hash)).sort()
}
const same = (a, b) => tips(a).join() === tips(b).join()

// A change with its operations named outright.
function transaction({ actor, seq, start, deps, ops }) {
  const others = [...new Set(ops.flatMap(op => [op.object, op.elem]).filter(id => id?.includes("@")).map(actorOf))].filter(a => a !== actor).sort()
  const ref = id => id === "_head" ? [null, 0] : [[actor, ...others].indexOf(actorOf(id)), counter(id)]
  const body = changeBody(ops.map(({ action, key, object, elem, pred, value }) => {
    if (action === "makeText") return { key, action: 4, meta: 0 }
    const row = { obj: ref(object), elem: ref(elem), links: pred.map(ref) }, raw = Buffer.from(value?.str ?? "")
    return action === "del" ? { ...row, action: 3, meta: 0 } : { ...row, insert: true, action: 1, meta: raw.length * 16 + 6, value: raw.toString("hex") }
  }), { actor, seq, start, deps, others })
  return { actor, seq, start, deps, ops, hash: digest(1, body).toString("hex"), bytes: frame(1, body) }
}
const append = (history, actor, ops, change = {}) => [...history, transaction({ actor, start: maxOp(history) + 1, deps: tips(history), ops,
  seq: history.filter(tx => tx.actor === actor).length + 1, ...change })]

// Every letter with its deletions, by visiting the tree of insertions from the
// greatest ID down. A fault leaves some operations unread.
function slotsOf(history, reads = () => true) {
  const ops = history.flatMap(tx => tx.ops.filter((op, i) => reads(op, i, tx))), slots = [], open = []
  const children = Map.groupBy(ops.filter(op => op.action === "insert"), op => op.elem)
  const gone = Map.groupBy(ops.filter(op => op.action === "del"), op => op.elem)
  const visit = elem => open.push(...(children.get(elem) ?? []).sort(order))
  for (visit("_head"); open.length; visit(slots.at(-1).id)) slots.push(open.pop())
  return slots.map(op => ({ ...op, links: (gone.get(op.id) ?? []).sort(order).map(({ id }) => id) }))
}
const shownIn = slots => slots.filter(slot => !slot.links.length)
const textOf = (history, reads) => shownIn(slotsOf(history, reads)).map(op => op.value.str).join("")
function look(history, reads) {
  const [{ key, id }] = history[0].ops, pointer = "/" + key.replaceAll("~", "~0").replaceAll("/", "~1")
  return clone({ state: { [key]: { text: textOf(history, reads) } }, objects: { [pointer]: id }, conflicts: {}, heads: tips(history),
    graph: Object.fromEntries(history.map(tx => [tx.hash, tx.deps])), actors: Object.fromEntries(history.map(tx => [tx.hash, tx.actor])) })
}

// The pinned change that a group makes, written apart from the runner's model.
function write(history, actor, group) {
  const object = history[0].ops[0].id, shown = shownIn(slotsOf(history)), ops = []
  const add = op => ops.push({ id: `${maxOp(history) + 1 + ops.length}@${actor}`, object, ...op })
  for (const [, , index, count, insert] of group) {
    const from = ops.length, gone = shown.slice(index, index + count)
    for (const str of insert) add({ action: "insert", elem: ops.length > from ? ops.at(-1).id : shown[index - 1]?.id ?? "_head", value: { str }, pred: [] })
    shown.splice(index, count, ...ops.slice(from))
    for (const { id } of gone) add({ action: "del", elem: id, pred: [id] })
  }
  return ops.length ? append(history, actor, ops) : history
}
const isOwn = (op, tx) => op.action === "del" && tx.ops.some(({ id }) => id === op.elem)
const erasedIn = tx => new Set(tx.ops.filter(op => isOwn(op, tx)).map(op => op.elem))
// What is left of a change without the letters that it erased itself. What was
// typed after one of them follows the nearest that stays.
function untraced(tx) {
  const gone = erasedIn(tx), up = elem => gone.has(elem) ? up(tx.ops.find(({ id }) => id === elem).elem) : elem
  return tx.ops.filter(op => op.action === "insert" ? !gone.has(op.id) : !gone.has(op.elem)).map(op => op.action === "insert" ? { ...op, elem: up(op.elem) } : op)
}

// Give changes other operations, or the same in another order. Everything later
// depends on the result, so rows, IDs, hashes and heads still agree.
function remake(history, change) {
  const ids = new Map(), hashes = new Map(), id = old => ids.get(old) ?? old
  return history.map(tx => {
    const { ops, ...fields } = { ops: tx.ops, start: tx.start, ...change(tx) }
    ops.forEach((op, i) => ids.set(op.id, `${fields.start + i}@${tx.actor}`))
    const next = transaction({ ...tx, ...fields, deps: tx.deps.map(hash => hashes.get(hash) ?? hash).sort(),
      ops: ops.map(op => ({ ...op, id: id(op.id), elem: id(op.elem), pred: op.pred.map(id) })) })
    hashes.set(tx.hash, next.hash)
    return next
  })
}

function rle(values, put) {
  const out = []
  let literal = []
  const flush = () => {
    if (literal.length) out.push(sleb(-literal.length), ...literal)
    literal = []
  }
  for (let i = 0, n; i < values.length; i += n) {
    for (n = 1; i + n < values.length && values[i + n] === values[i];) n++
    if (n === 1 && values[i] !== null) {
      literal.push(put(values[i]))
      continue
    }
    flush()
    out.push(...values[i] === null ? [[0], leb(n)] : [sleb(n), put(values[i])])
  }
  flush()
  return cat(...out)
}
const some = (values, put) => values.every(v => v === null) ? [] : put(values)
const ulebs = values => rle(values, leb)
function deltas(values) {
  let last = 0
  return rle(values.map(v => {
    if (v === null) return null
    const step = v - last
    last = v
    return step
  }), sleb)
}
function flags(values) {
  const out = []
  let current = false, n = 0
  for (const v of values) {
    if (v !== current) {
      out.push(leb(n))
      current = v
      n = 0
    }
    n++
  }
  return cat(...out, leb(n))
}
const rowsOf = history => [{ ...history[0].ops[0], links: [] }, ...slotsOf(history)]

// A synthetic save, with its changes in the order that they arrived. This is not
// adapter evidence by itself, but see the pinned files below. Faults change the
// rows, or the last operation that a change claims.
function document(history, { at = 0, pack = large, rows: edit = rows => rows, last = end } = {}) {
  const actors = [...new Set(history.map(tx => tx.actor))].sort(), heads = tips(history)
  const ref = id => !id || id === "_root" ? [null, null] : id === "_head" ? [null, 0] : [actors.indexOf(actorOf(id)), counter(id)]
  const rows = edit(rowsOf(history)), values = rows.map(op => Buffer.from(op.value?.str ?? ""))
  const ids = rows.map(op => ref(op.id)), objects = rows.map(op => ref(op.object)), elems = rows.map(op => ref(op.elem)), links = rows.flatMap(op => op.links.map(ref))
  const position = hash => history.findIndex(tx => tx.hash === hash)
  const tables = Object.entries({ changes: [
    [0x01, ulebs(history.map(tx => actors.indexOf(tx.actor)))], [0x03, deltas(history.map(tx => tx.seq))],
    [0x13, deltas(history.map(tx => last(tx)))], [0x23, deltas(history.map(() => 0))],
    [0x40, ulebs(history.map(tx => tx.deps.length))], [0x43, deltas(history.flatMap(tx => tx.deps.map(position)))], [0x56, ulebs(history.map(() => 7))],
  ], operations: [
    [0x01, some(objects.map(o => o[0]), ulebs)], [0x02, some(objects.map(o => o[1]), ulebs)],
    [0x11, some(elems.map(e => e[0]), ulebs)], [0x13, some(elems.map(e => e[1]), deltas)],
    [0x15, rle(rows.map(op => op.key ?? null), key => sized(Buffer.from(key)))], [0x21, ulebs(ids.map(o => o[0]))], [0x23, deltas(ids.map(o => o[1]))],
    [0x34, flags(rows.map(op => op.action === "insert"))], [0x42, ulebs(rows.map(op => ({ makeText: 4, insert: 1, del: 3 })[op.action]))],
    [0x56, ulebs(rows.map((op, i) => op.value ? values[i].length * 16 + 6 : 0))], [0x57, cat(...values)],
    [0x80, ulebs(rows.map(op => op.links.length))], [0x81, ulebs(links.map(l => l[0]))], [0x83, deltas(links.map(l => l[1]))],
  ] }).map(([table, columns]) => columns.filter(([, data]) => data.length).map(([spec, data]) => {
    const small = pack(table, spec, data, at)
    return small ? [spec | 8, small] : [spec, data]
  }))
  return frame(0, cat(leb(actors.length), ...actors.map(a => sized(Buffer.from(a, "hex"))), leb(heads.length), ...heads.map(h => Buffer.from(h, "hex")),
    ...tables.flatMap(columns => [leb(columns.length), ...columns.flatMap(([spec, data]) => [leb(spec), leb(data.length)])]),
    ...tables.flat().map(([, data]) => data), ...heads.map(position).map(leb)))
}

// Vectors worked by hand, letter IDs counting from 2.
function vector(id, key, text, { left, right, ...single }, actors = {}) {
  const on = group => group.map(edit => ["splice", [key], ...edit]), object = "1@aa"
  const letters = [...text].map((str, i) => ({ id: `${i + 2}@aa`, object, action: "insert", elem: i ? `${i + 1}@aa` : "_head", value: { str }, pred: [] }))
  const base = append([], "aa", [{ id: object, object: "_root", action: "makeText", key, pred: [] }, ...letters])
  return { id, ...actors, base, input: base.map(tx => tx.bytes), left: left.map(on), right: right.map(on),
    ...Object.fromEntries(Object.entries(single).map(([label, group]) => [label, on(group)])) }
}
// Both branches delete x, one before anything else and one after typing. Every
// resumed author but one last wrote a deletion, and the last file shows nothing.
const erased = vector("erased", "a~", "[x]", {
  left: [[[1, 1, ""], [1, 0, "ab"], [1, 1, ""]]], right: [[[2, 0, "B"], [1, 1, ""]]], late: [[2, 0, "!?"], [2, 1, ""]],
  next: [[2, 0, "z"], [2, 1, ""]], last: [[3, 1, ""], [1, 1, ""], [1, 0, "C"]], fresh: [[0, 4, ""], [0, 0, "q"], [0, 1, ""]],
})
// The right branch is a change without any row. late and next write nothing, the
// latter with two heads to keep, so two files and two histories are the same.
const quiet = vector("quiet", "t", "xy", {
  left: [[[0, 0, ""], [2, 0, ""]], [[1, 0, "p"], [1, 1, ""]]], right: [[[1, 1, ""], [0, 1, ""]]], late: [[0, 0, ""], [0, 0, ""]],
  next: [[0, 0, ""], [0, 0, ""]], last: [[0, 0, "m"], [0, 1, ""], [0, 0, "n"]], fresh: [[1, 0, "o"], [0, 1, ""]],
}, { leftActor: "bb00", rightActor: "bb" })
const own = [erased, quiet], scheduled = groupDocumentVectors(42), all = [...own, ...scheduled]

// What each of the nine processes is asked, derived here rather than taken from
// the route: its request and count, the stage and the histories around it. cuts
// has every history by name. Another writer gives those that it would make.
function derive(v, author = write) {
  const [a, b] = actorsOf(v), { base } = v, steps = labels.map(() => []), counts = labels.map(() => ({})), cuts = { base }
  const add = (at, name, stage, before, history, fields = {}) => {
    counts[at][name] = (counts[at][name] ?? 0) + 1
    steps[at].push({ at, name, call: `${name} ${counts[at][name]}`, stage: `${labels[at]}:${stage}`, before, history, fields })
  }
  const check = (at, key, h) => {
    add(at, "inspect", key + ":inspect", h, h)
    add(at, "changes", key + ":changes", h, h, { since: [] })
  }
  const load = (at, actor, key) => {
    add(at, "load", "load", [], cuts[key], { actor })
    check(at, key, cuts[key])
  }
  const receive = (at, key, before, h) => {
    if (h.length > before.length) add(at, "apply", "apply", before, h)
    check(at, key, h)
  }
  const edit = (at, actor, key, before, group) => {
    const h = cuts[key] = author(before, actor, group)
    add(at, "edit", "edit", before, h, { do: group })
    add(at, "delta", key + ":delta", before, h, { since: tips(before) })
    check(at, key, h)
    return h
  }
  const save = (at, key) => add(at, "save", key + ":save", cuts[key], cuts[key])
  for (const at of labels.keys()) add(at, "reset", "reset", [], [])
  add(0, "create", "create", [], [], { actor: "ff" })
  receive(0, "base", [], base)
  save(0, "base")
  load(1, a, "base")
  const left = v.left.reduce((h, group, i) => edit(1, a, "left" + i, h, group), base)
  load(2, b, "base")
  cuts.right = v.right.reduce((h, group, i) => edit(2, b, "right" + i, h, group), base)
  save(2, "right")
  load(3, b, "right")
  const late = edit(3, b, "late", cuts.right, v.late)
  load(4, "ff", "right")
  cuts.joined = [...cuts.right, ...left.slice(base.length)]
  receive(4, "joined", cuts.right, cuts.joined)
  save(4, "joined")
  load(5, a, "joined")
  edit(5, a, "next", cuts.joined, v.next)
  save(5, "next")
  load(6, b, "next")
  cuts.merged = [...cuts.next, ...late.slice(cuts.right.length)]
  receive(6, "merged", cuts.next, cuts.merged)
  edit(6, b, "last", cuts.merged, v.last)
  save(6, "last")
  load(7, a, "last")
  edit(7, a, "fresh", cuts.last, v.fresh)
  save(7, "fresh")
  load(8, "ff", "fresh")
  return { cuts, steps, asked: steps.flat() }
}
const plans = new Map()
function plan(v) {
  if (!plans.has(v)) plans.set(v, derive(v))
  return plans.get(v)
}

// Synthetic processes, never two at once. A process knows only a file that one
// before it saved and the changes that others exported. Faults replace a reply
// (inject), the history that the candidate reads from a file (read), what it makes
// of a group (author) or what it shows (show). Its first wrong reply is noted.
async function run(v, writer, { profile = "text-group-documents", carrier = threshold, pack = large, inject = () => {}, read = h => h,
  author = () => {}, show = () => {}, offers = () => {}, peers } = {}) {
  const processes = [], saved = [], held = new Map(), known = new Map(v.base.map(tx => [tx.bytes, tx]))
  let active = false, wrong
  async function session(role, visit) {
    assert.equal(active, false, "opened a process before the last one closed")
    active = true
    const at = processes.length, counts = {}, process = { role, calls: [], reads: [], loaded: [], delivered: [], exported: [] }
    processes.push(process)
    let history, before, filed = [], received = []
    try {
      await visit({ capabilities: offers(role, at) ?? (role === "rust" ? core : offered[profile]), call: async request => {
        validate("request", request)
        const { op, doc, data, since } = request
        let reply = null, name = op
        assert.equal(doc, op === "reset" ? undefined : "a")
        if (op === "create" || op === "load") {
          assert.equal(history, undefined)
          process.actor = request.actor
          history = []
          if (op === "load") {
            assert.ok(held.has(data), "loaded a file that nobody saved")
            process.loaded.push(data)
            filed = held.get(data)
            history = role === "candidate" ? read(filed) : filed
            if (!same(history, filed)) wrong ??= { at, call: "inspect 1" }
          }
        } else if (op === "apply") {
          process.delivered.push(...data)
          for (const hex of data) {
            const tx = known.get(canonical(hex))
            assert.ok(tx && !history.includes(tx), "delivered an unknown change, or one twice")
            assert.ok(tx.deps.every(dep => history.some(({ hash }) => hash === dep)), "delivered a change before its dependency")
            history = [...history, tx]
            if (filed.length) received.push(tx)
          }
        } else if (op === "edit") {
          before = history
          const honest = write(before, process.actor, request.do)
          history = (role === "candidate" && author({ at, before, history: honest, actor: process.actor, group: request.do })) || honest
          if (!same(history, honest)) wrong ??= { at, call: `delta ${(counts.delta ?? 0) + 1}`, split: history.length !== honest.length }
          for (const tx of history.slice(before.length)) known.set(tx.bytes, tx)
        } else if (op === "inspect") {
          const honest = look(history)
          process.reads.push(textOf(history))
          reply = (role === "candidate" && show({ history, filed, received })) || honest
          if (JSON.stringify(reply) !== JSON.stringify(honest)) wrong ??= { at, call: `inspect ${(counts.inspect ?? 0) + 1}` }
        } else if (op === "changes") {
          if (since.length) {
            assert.deepEqual(since, tips(before))
            name = "delta"
          }
          reply = history.slice(since.length ? before.length : 0).map(tx => carrier(tx.bytes, at))
        } else if (op === "save") reply = document(history, { at, pack })
        else assert.equal(op, "reset")
        counts[name] = (counts[name] ?? 0) + 1
        reply = inject({ role, at, name, call: `${name} ${counts[name]}`, reply, history }) ?? reply
        process.calls.push([request, reply])
        if (name === "delta") process.exported.push(reply)
        if (op === "save") {
          saved.push(reply)
          held.set(reply, history)
        }
        return reply
      } })
    } finally {
      active = false
    }
  }
  const result = await groupDocumentRoute(peers ?? { candidate: "candidate", rust: "rust", profile }, v, "right-first",
    writer, other(writer), peers ? undefined : session)
  return { processes, saved, result, known, wrong }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.writer} ${r.stage}: ${r.error}`)
// Nothing that is wrong is passed on, and no process starts after a failure.
function failedAt({ result: r, processes }, role, stage, status = "failed") {
  assert.deepEqual([r.status, r.stage], [status, `${role}:${stage}`], `${r.id}: ${r.error}`)
  assert.equal(processes.length, labels.indexOf(stage.split(":")[0]) + 1)
}
const on = (at, call, fault) => p => p.at === at && p.call === call ? fault(p) : undefined
const spelled = ({ actor, seq, start, ops }) => `${actor} ${seq} ${start}: ` + ops.map(({ action, elem, value }) => action === "del" ? "-" + elem : `${elem} ${value.str}`).join(", ")

// Worked by hand: what each process shows at every step, and each change as its
// actor, sequence number and first operation, then its letters, each with the one
// it follows, and its deletions.
for (const [v, shown, changes] of [
  [erased, [["[x]"], ["[x]", "[b]"], ["[x]", "[B]"], ["[B]", "[B?]"], ["[B]", "[bB]"], ["[bB]", "[bB]"], ["[bB]", "[bB?]", "[CB]"], ["[CB]", ""], [""]], {
    left0: "bb 1 5: -3@aa, 2@aa a, 6@bb b, -6@bb", right0: "bc 1 5: 3@aa B, -3@aa", late: "bc 2 7: 5@bc !, 7@bc ?, -7@bc",
    next: "bb 2 9: 7@bb z, -9@bb", last: "bc 3 11: -8@bc, -7@bb, 2@aa C", fresh: "bb 3 14: -2@aa, -13@bc, -5@bc, -4@aa, _head q, -18@bb",
  }],
  [quiet, [["xy"], ["xy", "xy", "xy"], ["xy", ""], ["", ""], ["", ""], ["", ""], ["", "", "n"], ["n", "o"], ["o"]], {
    left0: "", left1: "bb00 1 4: 2@aa p, -4@bb00", right0: "bb 1 4: -3@aa, -2@aa", late: "", next: "",
    last: "bb 2 6: _head m, -6@bb, _head n", fresh: "bb00 2 9: 8@bb o, -8@bb",
  }],
]) test(`hand-worked texts and changes across six files: ${v.id}`, async () => {
  for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile })
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads), shown)
    for (const [key, expected] of Object.entries(changes)) {
      assert.equal(route.result[key].map(hex => spelled(route.known.get(canonical(hex)))).join(), expected, key)
    }
  }
})

test("nine processes get whole groups and the very files and changes that others returned", async () => {
  for (const v of all) for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile, carrier: distinct, pack: marked }), { processes, saved, result: r } = route
    passed(route)
    assert.deepEqual([r.id, r.order, r.writer, r.reader], [v.id, "right-first", writer, other(writer)])
    assert.deepEqual(processes.map(p => p.role), labels.map((_, at) => roleAt(at, writer)))
    // One request for each group, even if it has no effect.
    const asked = processes.map(p => p.calls.map(([{ op, doc, data, ...fields }]) => [op, fields]))
    assert.deepEqual(asked, plan(v).steps.map(steps => steps.map(({ name, fields }) => [name === "delta" ? "changes" : name, fields])))

    assert.deepEqual(Object.entries(r.saves), files.map((key, i) => [key, saved[i]]))
    assert.equal(new Set(saved).size, files.length)
    const [base, right, joined, next, last, fresh] = saved
    assert.deepEqual(processes.map(p => p.loaded), [[], [base], [base], [right], [right], [joined], [next], [last], [fresh]])
    const left = processes[1].exported.flat(), late = processes[3].exported.flat()
    assert.deepEqual(processes.map(p => p.delivered), [v.input, [], [], [], left, [], late, [], []])
    assert.ok([...left, ...late].every(hex => typeOf(hex) === 2))
    const keys = [...v.left.map((_, i) => "left" + i), ...v.right.map((_, i) => "right" + i), "late", "next", "last", "fresh"]
    assert.deepEqual(keys.map(key => r[key]), processes.flatMap(p => p.exported))
  }
})

test("every vector of text-groups is scheduled first, then others, and a seed changes only its own", async () => {
  const shared = groupVectors(42)
  assert.equal(shared.length, 25)
  assert.deepEqual(scheduled.slice(0, 25), shared)
  assert.ok(scheduled.length > 25)
  assert.equal(new Set(all.map(v => v.id)).size, all.length)
  for (const v of scheduled) {
    assert.deepEqual(v.input.map(canonical), v.base.map(tx => tx.bytes))
    for (const { fields: { do: group } } of plan(v).asked) assert.ok(!group || group.length >= 1 && group.length <= 16, v.id)
  }
  for (const seed of [0, 2 ** 31 - 1]) {
    const some = groupDocumentVectors(seed), changed = some.filter((v, i) => JSON.stringify(v) !== JSON.stringify(scheduled[i]))
    assert.equal(some.length, scheduled.length)
    assert.ok(changed.length && changed.every(v => v.id.includes(String(seed))), changed.map(v => v.id).join())
    for (const v of changed) for (const writer of writers) passed(await run(v, writer))
  }
})

// Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381) saved these very bytes between them,
// whichever of the two was the writer. Each digest covers the six files.
const pinned = {
  erased: ["faf5518535972f71", "856f4a838c0f65cf00f1010301aa01bb01bc0156857f5dc8aa9dbe9b40b9cd0f5a0fdf89f32f4c62d83666706b62aa7a7eb3530701070308130723024008430856020e01040204110c130e1506210c230d340242045604570a80010b8101078301087e0002020102027f0102007d0100017f0403027e7f0406007f0002017d020102020002017d7f037f060700010a0000010a01000202000201020002027f0000017900020004017b0102027f7c7f02617e000a02007f0203017f0003027f0002017b0b7901027a02027e017c010a7f040a017f000a165b4361627a7842213f5d030003017e020002017f007e0102020103027908047e7b01030205"],
  quiet: ["77ccc75a188d69d1", "856f4a83a68c2a0500bb010301aa01bb02bb0001a5da5e3fa0a16e7076f6a877c90fc3f38e51437a911363a63fd9bb29a1143b800701050306130523024006430456020e010402041104130715052108230734024204560457058001048101058301057c000102017f0102007f017c0302000304007f0002017f02020002010407000105000001050100040200000103007e02007f017400057f0002017d0002007a01077e7c027f01057f0405017f0005166e6d7870790200040102017e02017c077e007f03"],
}
// The rows of those two files by hand, each with its deletions.
const rows = {
  erased: ["1@aa", "2@aa [ _head", "13@bc C 2@aa", "6@bb a 2@aa < 8@bb", "7@bb b 6@bb < 12@bc", "9@bb z 7@bb < 10@bb", "3@aa x 2@aa < 5@bb 6@bc",
    "5@bc B 3@aa", "7@bc ! 5@bc < 9@bc", "8@bc ? 7@bc < 11@bc", "4@aa ] 3@aa"],
  quiet: ["1@aa", "8@bb n _head", "6@bb m _head < 7@bb", "2@aa x _head < 5@bb", "4@bb00 p 2@aa < 5@bb00", "3@aa y 2@aa < 4@bb"],
}
test("synthetic files are what both pinned products saved, and hold the rows worked by hand", async () => {
  for (const v of own) {
    const { cuts } = plan(v), [sum, last] = pinned[v.id]
    assert.equal(createHash("sha256").update(files.map(key => document(cuts[key])).join("")).digest("hex").slice(0, 16), sum)
    assert.equal(document(cuts.last), last)
    const row = ({ id, elem, value, links }) => [id, ...value ? [value.str, elem] : [], ...links.length ? ["<", ...links] : []].join(" ")
    assert.deepEqual(rowsOf(cuts.last).map(row), rows[v.id])
  }
})

// What every other fault relies on: changes that no row of their own shows whole.
test("files hold changes that begin and end with a deletion, erase their own letters, or have no row", () => {
  const found = new Map()
  for (const v of scheduled) for (const at of [3, 5, 6, 7]) {
    const history = plan(v).steps[at][1].history, actor = plan(v).steps[at][1].fields.actor, mine = history.findLast(tx => tx.actor === actor)
    for (const [name, test] of Object.entries({
      "begins": tx => tx.ops[0].action === "del", "ends": tx => tx.ops.at(-1).action === "del", "erases": tx => erasedIn(tx).size,
      "no row": tx => tx.ops.every(op => op.action === "del"), "resumes after a deletion": tx => tx === mine && tx.ops.at(-1).action === "del",
    })) if (history.slice(v.base.length).some(test)) found.set(name, (found.get(name) ?? new Set()).add(at))
  }
  for (const name of ["begins", "ends", "erases", "no row", "resumes after a deletion"]) assert.ok(found.get(name)?.size >= 3, `${name}: ${[...found.get(name) ?? []]}`)
})

// Files that each have one thing wrong about a group. All but the last kind are
// sound on their own, so only the history can tell.
const changeOf = (history, id) => history.find(tx => tx.ops.some(op => op.id === id))
const gone = history => new Set(history.flatMap(tx => [...erasedIn(tx)]))
const unlink = drop => (rows, history) => rows.map(row => ({ ...row, links: row.links.filter(id => !drop(changeOf(history, id), id, row)) }))
// What was typed after a letter that its own change erased follows the nearest
// one before it that stays.
function hoist(rows, erased) {
  const up = elem => erased.has(elem) ? up(rows.find(({ id }) => id === elem).elem) : elem
  return rows.map(row => ({ ...row, elem: up(row.elem) }))
}
const rowFaults = {
  "letters erased in their own change are left out": [(rows, history) => hoist(rows, gone(history)).filter(({ id }) => !gone(history).has(id)), /operation count/, { erased: ["joined", "next", "last", "fresh"], quiet: ["joined", "next", "last", "fresh"] }],
  "what was typed after such a letter moves up": [(rows, history) => hoist(rows, gone(history)), /wrong element/, { erased: ["joined", "next", "last", "fresh"] }],
  "the deletions of one letter are in another order": [rows => rows.map(row => ({ ...row, links: row.links.toReversed() })), /successor order/, { erased: ["joined", "next", "last", "fresh"] }],
  "a letter's deletion by its own change is forgotten": [unlink((tx, id, row) => changeOf([tx], row.id)), /successor count/, { erased: ["joined", "next", "last", "fresh"], quiet: ["joined", "next", "last", "fresh"] }],
  "the deletion that begins a change is forgotten": [unlink((tx, id) => tx.ops[0].id === id), /successor count/, { erased: ["joined", "next", "last", "fresh"], quiet: ["right", "joined", "next", "last", "fresh"] }],
  "the deletion that ends a change is forgotten": [unlink((tx, id) => tx.ops.at(-1).id === id), /successor count/, { erased: ["right", "joined", "next", "last", "fresh"], quiet: ["right", "joined", "next", "last", "fresh"] }],
  "the deletions of a change are numbered from left to right": [(rows, history) => {
    const order = new Map(history.flatMap(tx => {
      const found = rows.flatMap(row => row.links).filter(id => changeOf([tx], id))
      return found.map((id, i) => [id, found.toSorted((a, b) => counter(a) - counter(b))[i]])
    }))
    return rows.map(row => ({ ...row, links: row.links.map(id => order.get(id)) }))
  }, /wrong successors/, { erased: ["joined", "next", "last", "fresh"], quiet: ["right", "joined", "next", "last", "fresh"] }],
  "deletions have rows too": [rows => rows.flatMap(row => [row, ...row.links.map(id => ({ id, action: "del", object: row.object, elem: row.id, links: [] }))]), /operation count/,
    { erased: ["right", "joined", "next", "last", "fresh"], quiet: ["right", "joined", "next", "last", "fresh"] }, ["document-no-deletes"]],
}
async function refused(v, key, wrong, reason) {
  const i = files.indexOf(key), at = savedBy[i], route = await run(v, writerFor(at), { inject: on(at, "save 1", () => wrong) })
  failedAt(route, "candidate", `${labels[at]}:${key}:witness`)
  if (reason) assert.match(route.result.error, reason)
  // It is kept as evidence after those before it.
  assert.deepEqual(Object.entries(route.result.saves), files.slice(0, i + 1).map((file, j) => [file, j === i ? wrong : route.saved[j]]))
}
for (const [name, [fault, reason, where, rules = []]] of Object.entries(rowFaults)) test(`reject every save in which ${name}`, async () => {
  const caught = {}
  for (const v of all) for (const key of files) {
    const history = plan(v).cuts[key], wrong = document(history, { rows: rows => fault(rows, history) })
    if (wrong === document(history)) continue
    assert.deepEqual([...inspectFile(Buffer.from(wrong, "hex")).broken], rules)
    await refused(v, key, wrong, reason)
    caught[v.id] = [...caught[v.id] ?? [], key]
  }
  for (const v of own) assert.deepEqual(caught[v.id], where[v.id])
})
test("reject a save in which a change ends with its last letter, as its rows suggest", async () => {
  const last = tx => Math.max(tx.start - 1, ...tx.ops.filter(op => op.action !== "del").map(op => counter(op.id)))
  for (const v of own) for (const key of files.slice(1)) await refused(v, key, document(plan(v).cuts[key], { last }), /wrong maximum/)
})

// The same changes as a reader might put them together again from a file. All
// that depends on them agrees: only the hashes tell, if the text does not.
const isDeletion = op => op.action === "del"
const lettersFirst = ops => [...ops.filter(op => !isDeletion(op)), ...ops.filter(isDeletion)]
const readFaults = {
  "begins with its first letter": [tx => {
    const first = tx.ops.findIndex(op => !isDeletion(op))
    return first > 0 ? { ops: tx.ops.slice(first), start: tx.start + first } : {}
  }, { erased: ["merge:next:inspect", "next:joined:inspect"], quiet: undefined }],
  "ends with its last letter": [tx => ({ ops: tx.ops.slice(0, tx.ops.findLastIndex(op => !isDeletion(op)) + 1) }),
    { erased: ["late:right:inspect", "next:joined:inspect"], quiet: ["late:right:inspect", "next:joined:inspect"] }],
  "has lost the deletions of its own letters": [tx => ({ ops: tx.ops.filter(op => !isOwn(op, tx)) }),
    { erased: ["merge:next:inspect", "next:joined:inspect"], quiet: ["merge:next:inspect", "next:joined:inspect"] }],
  "has lost the letters it erased": [tx => ({ ops: untraced(tx) }),
    { erased: ["merge:next:inspect", "next:joined:inspect"], quiet: ["merge:next:inspect", "next:joined:inspect"] }],
  "has its deletions after its letters": [tx => ({ ops: lettersFirst(tx.ops) }),
    { erased: ["merge:next:inspect", "next:joined:inspect"], quiet: ["return:fresh:inspect", "fresh:last:inspect"] }],
  "has its deletions in the order of the letters": [(tx, history) => {
    const place = new Map(slotsOf(history).map(({ id }, i) => [id, i])), sorted = tx.ops.filter(isDeletion).sort((a, b) => place.get(a.elem) - place.get(b.elem))
    return { ops: tx.ops.map(op => isDeletion(op) ? sorted.shift() : op) }
  }, { erased: ["merge:next:inspect", "next:joined:inspect"], quiet: ["late:right:inspect", "next:joined:inspect"] }],
}

// Run a candidate with one wrong rule. It fails at its first wrong reply, and if
// it has none then the route passes. Return where it failed, by vector.
async function exposed(faults, vectors) {
  const caught = {}
  for (const v of vectors) for (const writer of writers) {
    const route = await run(v, writer, faults), { wrong, processes, result } = route
    if (!wrong) {
      passed(route)
      continue
    }
    const step = plan(v).asked.find(({ at, call }) => at === wrong.at && call === wrong.call)
    failedAt(route, "candidate", step.stage)
    if (step.name === "delta") assert.ok(result.error.startsWith("difference at $/delta/" + (wrong.split ? "length" : "0")), result.error)
    assert.equal(processes.at(-1).calls.length, plan(v).steps[wrong.at].indexOf(step) + 1)
    caught[v.id] = [...caught[v.id] ?? [], step.stage]
  }
  return caught
}
for (const [name, [fault, where]] of Object.entries(readFaults)) test(`reject a file, or what was read from one, if a change ${name}`, async () => {
  const read = h => remake(h, tx => fault(tx, h))
  // A product that saves every file right can still be wrong about what it loads.
  const { erased, quiet } = await exposed({ read }, all)
  assert.deepEqual({ erased, quiet }, where)
  for (const v of all) for (const key of files) {
    const history = plan(v).cuts[key], wrong = read(history)
    if (!same(wrong, history)) await refused(v, key, document(wrong))
  }
  // Or show it right, and only export it wrong.
  for (const v of own) for (const { at, name, call, stage, history } of plan(v).asked) {
    if (name !== "changes" || same(read(history), history)) continue
    const route = await run(v, writerFor(at), { inject: on(at, call, () => read(history).map(tx => tx.bytes)) })
    failedAt(route, "candidate", stage)
    assert.match(route.result.error, /^difference at \$\/changes/)
  }
})
test("a change put together wrong can look just the same as the right one", () => {
  for (const [v, name] of [[erased, "begins with its first letter"], [erased, "has lost the letters it erased"], [erased, "has its deletions after its letters"],
    [quiet, "has its deletions in the order of the letters"]]) {
    const { joined } = plan(v).cuts, wrong = remake(joined, tx => readFaults[name][0](tx, joined))
    assert.ok(!same(wrong, joined))
    assert.equal(textOf(wrong), textOf(joined), name)
  }
})

// Writers that give a group another shape. Both the edit and a file of such
// edits must fail, and the path tells a wrong number of changes from a wrong one.
const split = (history, actor, group) => group.reduce((h, edit) => write(h, actor, [edit]), history)
function tidy(history, actor, group) {
  const honest = write(history, actor, group), [tx] = honest.slice(history.length), erased = tx && erasedIn(tx)
  if (!erased?.size) return honest
  const ops = untraced(tx)
  return ops.length ? remake(honest, change => change === tx ? { ops } : {}) : history
}
const reordered = (history, actor, group) => remake(write(history, actor, group), tx => history.includes(tx) ? {} : { ops: lettersFirst(tx.ops) })
const marking = (history, actor, group) => {
  const honest = write(history, actor, group)
  return same(honest, history) ? append(history, actor, []) : honest
}
for (const [name, writes, where, saves] of [
  ["each splice is a change", split, { erased: ["late:late:delta", "left:left0:delta"], quiet: ["merge:last:delta", "left:left1:delta"] }],
  ["letters erased in their own group leave no trace", tidy, { erased: ["late:late:delta", "left:left0:delta"], quiet: ["merge:last:delta", "left:left1:delta"] }],
  ["deletions are written after letters", reordered, { erased: ["merge:last:delta", "left:left0:delta"], quiet: ["merge:last:delta"] }],
  ["a group without effect is a change", marking, { erased: undefined, quiet: ["late:late:delta", "left:left0:delta"] }],
]) test(`reject a writer, and a save of what it wrote, if ${name}`, async () => {
  const { erased, quiet } = await exposed({ author: p => writes(p.before, p.actor, p.group) }, all)
  assert.deepEqual({ erased, quiet }, where)
  let faults = 0
  for (const v of all) {
    const { cuts } = plan(v), others = derive(v, writes).cuts
    for (const key of files) if (!same(others[key], cuts[key])) {
      await refused(v, key, document(others[key]))
      faults++
    }
  }
  assert.ok(faults > 5)
})

// An actor and its counts have to come from the file, as nothing else says where
// it stopped. The last operation is often a deletion, which has no row.
const resumed = { 3: "late", 5: "next", 6: "last", 7: "fresh" }
const mine = ({ before, actor }) => before.filter(tx => tx.actor === actor)
const stored = history => Math.max(...rowsOf(history).map(({ id }) => counter(id)))
const every = ["late", "next", "last", "fresh"]
for (const [name, change, where] of [
  ["it takes a new actor", () => ({ actor: "ff", seq: 1 }), { erased: every, quiet: ["last", "fresh"] }],
  ["its sequence starts again", () => ({ seq: 1 }), { erased: every, quiet: ["last", "fresh"] }],
  ["its sequence repeats its last", ({ tx }) => ({ seq: tx.seq - 1 }), { erased: every, quiet: ["last", "fresh"] }],
  ["it counts from the last row", ({ before }) => ({ start: stored(before) + 1 }), { erased: ["late", "next", "last"], quiet: ["last"] }],
  ["it counts from its own last operation", p => ({ start: end(mine(p).at(-1)) + 1 }), { erased: ["last", "fresh"], quiet: ["fresh"] }],
  ["it counts from the first operation of its last change", p => ({ start: mine(p).at(-1).start + 1 }), { erased: every, quiet: ["last", "fresh"] }],
  ["it depends on its own last change", p => ({ deps: [mine(p).at(-1).hash] }), { erased: ["next", "last", "fresh"], quiet: ["last", "fresh"] }],
  ["it has lost one of two heads", ({ tx }) => ({ deps: tx.deps.slice(-1) }), { erased: ["next", "last"], quiet: ["last"] }],
]) test(`reject a resumed author if ${name}`, async () => {
  const caught = { erased: [], quiet: [] }
  for (const v of own) for (const [at, key] of Object.entries(resumed)) {
    const author = p => {
      const [tx] = p.history.slice(p.before.length)
      if (p.at !== +at || !tx) return
      const { actor = tx.actor, start = tx.start, ...fields } = change({ ...p, tx }), ids = new Map(tx.ops.map((op, i) => [op.id, `${start + i}@${actor}`])), id = old => ids.get(old) ?? old
      return [...p.before, transaction({ ...tx, actor, start, ...fields, ops: tx.ops.map(op => ({ ...op, id: id(op.id), elem: id(op.elem), pred: op.pred.map(id) })) })]
    }
    const route = await run(v, writerFor(+at), { author })
    if (!route.wrong) {
      passed(route)
      continue
    }
    failedAt(route, "candidate", `${labels[at]}:${key}:delta`)
    assert.match(route.result.error, /^difference at \$\/delta\/0/)
    caught[v.id].push(key)
  }
  assert.deepEqual(caught, where)
})

// Exports and files stay right, so only the text can expose these readers.
for (const [name, reads, where] of [
  ["a letter that its own change erased, once it is in a file", p => (op, i, tx) => !(isOwn(op, tx) && p.filed.includes(tx)),
    { erased: ["merge:next:inspect", "next:joined:inspect"], quiet: ["merge:next:inspect", "next:joined:inspect"] }],
  ["what was deleted after the last letter of a change, once it is in a file", p => (op, i, tx) => !(p.filed.includes(tx) && tx.ops.slice(i).every(isDeletion)),
    { erased: ["late:right:inspect", "next:joined:inspect"], quiet: ["late:right:inspect", "next:joined:inspect"] }],
  ["only the first operation of a group that arrives after its file", p => (op, i, tx) => !i || !p.received.includes(tx),
    { erased: ["join:joined:inspect"], quiet: ["join:joined:inspect"] }],
]) test(`reject a reader that shows ${name}`, async () => {
  const { erased, quiet } = await exposed({ show: p => look(p.history, reads(p)) }, all)
  assert.deepEqual({ erased, quiet }, where)
})

test("a missing, repeated, split or damaged change is never passed on, and is blamed on its own role", async () => {
  // The last change as two, or its first operation alone.
  function parts(tx, i) {
    const first = transaction({ ...tx, ops: tx.ops.slice(0, i) })
    return [first, transaction({ ...tx, seq: tx.seq + 1, start: tx.start + i, deps: [first.hash], ops: tx.ops.slice(i) })].map(part => part.bytes)
  }
  let faults = 0
  for (const v of own) for (const { at, name, call, stage, before, history } of plan(v).asked) {
    if (!["changes", "delta"].includes(name) || name === "delta" && before === history) continue
    const tx = history.at(-1)
    for (const damage of [list => list.slice(0, -1), list => [...list, packed(list.at(-1))], list => [...list.slice(0, -1), ...parts(tx, tx.ops.length - 1)],
      list => list.with(-1, parts(tx, 1)[0]), list => list.with(-1, list.at(-1).slice(0, 8) + "00000000" + list.at(-1).slice(16)), list => list.with(-1, list.at(-1) + "00")]) {
      for (const writer of writers) {
        let wrong
        const route = await run(v, writer, { inject: on(at, call, p => wrong = damage(p.reply)) })
        failedAt(route, roleAt(at, writer), stage)
        assert.equal(route.processes[at].calls.at(-1)[1], wrong)
        faults++
      }
    }
  }
  assert.equal(faults, (17 + 6 + 18 + 4) * 12)
})

test("a stale file or a refused request ends the route there, and a group gets one null", async () => {
  for (const v of own) for (const [i, key] of files.entries()) for (const stale of files.slice(0, i)) {
    const { cuts } = plan(v), at = savedBy[i], old = document(cuts[stale])
    if (!same(cuts[stale], cuts[key])) await refused(v, key, old)
    else passed(await run(v, writerFor(at), { inject: on(at, "save 1", () => old) }))
  }
  for (const v of own) for (const { at, name, call, stage, fields } of plan(v).asked) {
    for (const [properties, status] of [[{ status: "failed" }, "failed"], [{}, "infrastructure-error"]]) {
      failedAt(await run(v, writerFor(at), { inject: on(at, call, () => { throw Object.assign(Error("request rejected"), properties) }) }), "candidate", stage, status)
    }
    if (name === "edit") failedAt(await run(v, writerFor(at), { inject: on(at, call, () => fields.do.map(() => null)) }), "candidate", stage)
  }
})

const partial = all => all.map(c => all.filter(x => x !== c))
// Groups through changes and files of single splices, offered together, say
// nothing about files of groups. Nor does formatting.
const ineligible = [[], ...partial(narrow), ...partial(core), narrow.with(3, "root-text-group-documents@2"), ["root-text-group-documents@1"],
  ["read", "splices", "writes", "documents", "saves"].map(c => `root-text-mark-${c}@1`), [...core.slice(1), ...narrow.slice(0, 3)]]
test("each of the nine processes must offer the profile that was scheduled", async () => {
  const offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const [at, label] of labels.entries()) for (const writer of writers) {
    const role = roleAt(at, writer), refused = role === "rust" ? [narrow, ...ineligible] : [core, ...ineligible]
    for (const caps of refused) failedAt(await run(erased, writer, offer(role, caps, at)), role, label + ":hello")
  }
  failedAt(await run(erased, "candidate", { profile: "core", ...offer("candidate", narrow) }), "candidate", "prepare:hello")
  for (const caps of partial(core)) passed(await run(erased, "candidate", offer("candidate", [...caps, ...narrow])))
  for (const caps of [narrow, ...partial(narrow)]) passed(await run(erased, "candidate", { profile: "core", ...offer("candidate", [...core, ...caps]) }))
})

const hello = (capabilities, version = "1") => JSON.stringify({ ok: { protocol: 2, version, capabilities } })
const answering = (...args) => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(...args))})); process.stdin.resume()`] })
test("an incomplete profile is unsupported and passes nothing", async () => {
  for (const capabilities of ineligible) {
    const report = await textGroupDocuments("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["text-group-documents", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await textGroupDocuments("control", answering(narrow, "2"), 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
})

test("the command never passes groups and files apart, and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "text-group-documents-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 3)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "text-group-documents", ...args], { encoding: "utf8", maxBuffer: 2 ** 26, cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "text-group-documents", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, clone(groupDocumentVectors(7)))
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

// Real processes, one at a time, each replaying one recorded conversation and
// nothing else. One used for a second conversation, or closed too early, or
// marked as broken, exits unsuccessfully.
const replay = `
  const [hello, scripts, broken] = JSON.parse(process.argv[1])
  let live = scripts.map((steps, i) => ({ steps, i })), at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return console.log(hello)
    live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
    if (!live.length) process.exit(3)
    console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
  }).on("close", () => { process.exitCode = !live.some(({ steps }) => steps.length === at) ? 4 : live[0].i === broken ? 1 : 0 })`
test("every process is fresh and must exit cleanly", async () => {
  for (const writer of writers) {
    const recorded = await run(erased, writer, { carrier: distinct, pack: marked })
    passed(recorded)
    const live = broken => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken])])] }
      }
      return run(erased, writer, { peers: { candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "text-group-documents" } })
    }
    assert.deepEqual((await live()).result, recorded.result)
    // The late author and the last process save nothing that could tell.
    for (const at of [3, 8]) {
      const { result: r } = await live(at)
      assert.deepEqual([r.status, r.stage], ["failed", `${roleAt(at, writer)}:${labels[at]}:exit`])
    }
  }
})
