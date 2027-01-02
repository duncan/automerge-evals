import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { changeBody, inspectFile } from "../runner/format.js"
import { markEdit } from "../runner/mark-model.js"
import { markSaveRoute, markSaves, markSaveVectors } from "../runner/mark-saves.js"
import { markedWriteInputs } from "../runner/mark-writes.js"
import { validate } from "../runner/schema.js"

// What is new when authors of marks resume from files. tests/mark-writes.test.js
// has the finer controls of pairs and exports, tests/text-documents.test.js those
// of the nine processes, and tests/mark-document-witness.test.js those of rows.
const core = ["core@1", "text@1", "marks@1", "spans@1", "changes@1", "conflicts@1", "binary@1"]
const narrow = ["read", "splices", "writes", "documents", "saves"].map(c => `root-text-mark-${c}@1`)
const offered = { core, "mark-saves": narrow }, profiles = Object.keys(offered)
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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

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
const maxOp = history => Math.max(0, ...history.map(tx => tx.start + tx.ops.length - 1))
function tips(history) {
  const named = new Set(history.flatMap(tx => tx.deps))
  return history.map(tx => tx.hash).filter(hash => !named.has(hash)).sort()
}

// Every slot of the text, by visiting the tree of insertions from the greatest
// ID down. Written apart from the runner's model. The heads name a history.
const trees = new Map()
function slotsOf(history) {
  const name = tips(history).join()
  if (!trees.has(name)) {
    const ops = history.flatMap(tx => tx.ops), slots = [], open = []
    const children = Map.groupBy(ops.filter(op => op.action !== "makeText" && op.action !== "del"), op => op.elem)
    const visit = elem => open.push(...(children.get(elem) ?? []).sort(order))
    for (visit("_head"); open.length; visit(slots.at(-1).id)) slots.push(open.pop())
    const gone = Map.groupBy(ops.filter(op => op.action === "del"), op => op.elem)
    trees.set(name, slots.map(op => ({ ...op, links: (gone.get(op.id) ?? []).sort(order).map(({ id }) => id),
      shown: op.action === "insert" && !gone.has(op.id), mark: op.action === "markEnd" ? `${counter(op.id) - 1}@${actorOf(op.id)}` : op.id })))
  }
  return trees.get(name)
}

// The pinned gap. Follow the last begin that expands or end that does not, but
// never stop between a begin that expands and its end. A fault sees the edges as
// see does, or not at all where it returns nothing.
function gap(history, index, see = slot => slot) {
  const slots = slotsOf(history), shown = slots.filter(slot => slot.shown), previous = shown[index - 1], next = shown[index], stops = []
  for (const slot of slots.slice(previous ? slots.indexOf(previous) + 1 : 0, next && slots.indexOf(next))) {
    const edge = slot.action !== "insert" && see(slot)
    if (!edge) continue
    const begun = stops.findIndex(stop => stop.mark === edge.mark)
    if (begun >= 0) stops.length = begun
    else if (edge.expand === (edge.action === "markBegin")) stops.push(edge)
  }
  return (stops.at(-1) ?? previous)?.id ?? "_head"
}
// The anchors of the change that an edit makes. Later letters follow the first.
function anchored(history, tx, [action, , from, to], see) {
  const elems = tx.ops.map(op => op.elem)
  if (action !== "splice") return [gap(history, from, see), from === to ? tx.ops[0].id : gap(history, to, see)]
  return tx.ops[0].action === "insert" ? elems.with(0, gap(history, from, see)) : elems
}

// A change with its operations named outright.
function transaction({ actor, seq, start, deps, ops }) {
  const others = [...new Set(ops.flatMap(op => [op.object, op.elem, ...op.pred]).filter(id => id.includes("@")).map(actorOf))].filter(a => a !== actor).sort()
  const ref = id => id === "_head" ? [null, 0] : [[actor, ...others].indexOf(actorOf(id)), counter(id)]
  const body = changeBody(ops.map(({ action, object, elem, pred, value, name, expand }) => {
    const row = { obj: ref(object), elem: ref(elem), links: pred.map(ref) }
    if (action === "del") return { ...row, action: 3, meta: 0 }
    const scalar = { insert: true, meta: metadata(value), value: Buffer.from(value?.str ?? "").toString("hex") }
    return { ...row, ...scalar, ...(action === "insert" ? { action: 1 } : { action: 7, expand }), ...(action === "markBegin" && { name }) }
  }), { actor, seq, start, deps, others })
  return { actor, seq, start, deps, ops, hash: digest(1, body).toString("hex"), bytes: frame(1, body) }
}
const metadata = value => value?.str !== undefined ? Buffer.byteLength(value.str) * 16 + 6 : value?.bool === undefined ? 0 : value.bool ? 2 : 1
// The same change as another author, or another count, would have made it.
function reissue(tx, { actor = tx.actor, start = tx.start, ...change }) {
  const own = new Map(tx.ops.map((op, i) => [op.id, `${start + i}@${actor}`])), id = old => own.get(old) ?? old
  return transaction({ ...tx, actor, start, ...change, ops: tx.ops.map(op => ({ ...op, id: id(op.id), elem: id(op.elem) })) })
}

// The marks around each visible letter. A fault leaves some out, or decides
// otherwise between two of one name.
function read(history, covers = () => true, later = order) {
  const [text] = history[0].ops, ranges = [], runs = [], open = new Set()
  let before, at = 0
  for (const slot of slotsOf(history)) {
    if (slot.action === "markBegin") open.add(slot)
    if (slot.action === "markEnd") for (const mark of open) if (mark.id === slot.mark) open.delete(mark)
    if (!slot.shown) continue
    const top = new Map([...open].filter(mark => covers(mark, slot)).sort(later).map(({ name, value }) => [name, value]))
    const now = Object.fromEntries([...top].filter(([, value]) => !same(value, { null: null })).sort(([a], [b]) => a < b ? -1 : 1))
    for (const [name, value] of Object.entries(now)) {
      const last = ranges.findLast(range => range.name === name)
      if (last?.end === at && same(last.value, value)) last.end++
      else ranges.push({ name, start: at, end: at + 1, value })
    }
    if (before && same(before, now)) runs.at(-1).text += slot.value.str
    else runs.push({ text: slot.value.str, ...(Object.keys(now).length && { marks: now }) })
    before = now
    at++
  }
  const pointer = "/" + text.key.replaceAll("~", "~0").replaceAll("/", "~1"), report = list => list.length ? { [pointer]: list } : {}
  return clone({
    state: { [text.key]: { text: runs.map(run => run.text).join("") } }, objects: { [pointer]: text.id }, conflicts: {}, heads: tips(history),
    graph: Object.fromEntries(history.map(tx => [tx.hash, tx.deps])), actors: Object.fromEntries(history.map(tx => [tx.hash, tx.actor])),
    marks: report(ranges), spans: report(runs),
  })
}
const looks = history => Object.values(read(history)).filter((_, i) => [0, 6, 7].includes(i))
// Plain text, and [text|name,name=value] for what is marked.
const spell = history => (Object.values(read(history).spans)[0] ?? []).map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks)
  .map(([name, value]) => name + (value.bool ? "" : "=" + JSON.stringify(Object.values(value)[0]))).join()}]` : text).join("")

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

// A synthetic save, with its changes in the order that they arrived. This is not
// adapter evidence by itself, but see the digests below. A fault changes the rows.
function document(changes, { at = 0, pack = large, rows: edit = rows => rows } = {}) {
  const actors = [...new Set(changes.map(tx => tx.actor))].sort(), heads = tips(changes)
  const ref = id => !id || id === "_root" ? [null, null] : id === "_head" ? [null, 0] : [actors.indexOf(actorOf(id)), counter(id)]
  const rows = edit([{ ...changes[0].ops[0], links: [] }, ...slotsOf(changes)]), values = rows.map(op => Buffer.from(op.value?.str ?? ""))
  const ids = rows.map(op => ref(op.id)), objects = rows.map(op => ref(op.object)), elems = rows.map(op => ref(op.elem)), links = rows.flatMap(op => op.links.map(ref))
  const position = hash => changes.findIndex(tx => tx.hash === hash)
  const tables = Object.entries({ changes: [
    [0x01, ulebs(changes.map(tx => actors.indexOf(tx.actor)))], [0x03, deltas(changes.map(tx => tx.seq))],
    [0x13, deltas(changes.map(tx => tx.start + tx.ops.length - 1))], [0x23, deltas(changes.map(() => 0))],
    [0x40, ulebs(changes.map(tx => tx.deps.length))], [0x43, deltas(changes.flatMap(tx => tx.deps.map(position)))], [0x56, ulebs(changes.map(() => 7))],
  ], operations: [
    [0x01, some(objects.map(o => o[0]), ulebs)], [0x02, some(objects.map(o => o[1]), ulebs)],
    [0x11, some(elems.map(e => e[0]), ulebs)], [0x13, some(elems.map(e => e[1]), deltas)],
    [0x15, rle(rows.map(op => op.key ?? null), key => sized(Buffer.from(key)))], [0x21, ulebs(ids.map(o => o[0]))], [0x23, deltas(ids.map(o => o[1]))],
    [0x34, flags(rows.map(op => op.action !== "makeText"))], [0x42, ulebs(rows.map(op => ({ makeText: 4, insert: 1 })[op.action] ?? 7))],
    [0x56, ulebs(rows.map(op => metadata(op.value)))], [0x57, cat(...values)],
    [0x80, ulebs(rows.map(op => op.links.length))], [0x81, ulebs(links.map(l => l[0]))], [0x83, deltas(links.map(l => l[1]))],
    [0x94, rows.some(op => op.expand) ? flags(rows.map(op => !!op.expand)) : []],
    [0xa5, some(rows.map(op => op.name ?? null), names => rle(names, name => sized(Buffer.from(name))))],
  ] }).map(([table, columns]) => columns.filter(([, data]) => data.length).map(([spec, data]) => {
    const small = pack(table, spec, data, at)
    return small ? [spec | 8, small] : [spec, data]
  }))
  return frame(0, cat(leb(actors.length), ...actors.map(a => sized(Buffer.from(a, "hex"))), leb(heads.length), ...heads.map(h => Buffer.from(h, "hex")),
    ...tables.flatMap(columns => [leb(columns.length), ...columns.flatMap(([spec, data]) => [leb(spec), leb(data.length)])]),
    ...tables.flat().map(([, data]) => data), ...heads.map(position).map(leb)))
}

// Vectors worked by hand, letter IDs counting from 2.
function vector(id, key, text, marks, steps, actors = {}) {
  const on = ([action, ...rest]) => [action, [key], ...rest]
  const base = marks.reduce((h, edit) => markEdit(h, "aa", on(edit)), markEdit([], "aa", ["put", [key], { text }]))
  return { id, ...actors, base, input: base.map(tx => tx.bytes),
    ...Object.fromEntries(Object.entries(steps).map(([label, edit]) => [label, Array.isArray(edit[0]) ? edit.map(on) : on(edit)])) }
}
const yes = { bool: true }, no = { bool: false }
const mark = (start, end, name, expand, value = yes) => ["mark", start, end, name, value, expand]
const unmark = (start, end, name, expand) => ["unmark", start, end, name, expand]
// left marks b and c and deletes both, so joined holds two marks over nothing. N
// is typed at their edges from that file alone, inside q but after p. Then a mark
// arrives from someone who saw neither N nor the deletions, and covers N. The end
// of the last mark goes before the ends of q and l, which both expand.
const kept = vector("kept", "a~", "abc", [mark(1, 2, "p", "none")], {
  left: [mark(1, 3, "q", "after"), ["splice", 1, 2, ""]], right: [["splice", 3, 0, "d"]], late: mark(1, 3, "l", "after", { str: "u" }),
  next: ["splice", 1, 0, "N"], last: unmark(1, 2, "q", "before"), fresh: ["splice", 2, 0, "F"],
})
// The right branch writes nothing, so its file holds the base again. The delayed
// removal has the counters of the mark that it meets, and the lesser actor.
const outranked = vector("outranked", "t", "xy", [], {
  left: [mark(0, 2, "b", "none")], right: [mark(0, 0, "b", "none")], late: unmark(0, 2, "b", "none"),
  next: mark(0, 1, "b", "before", no), last: ["splice", 0, 1, ""], fresh: unmark(0, 1, "b", "both"),
}, { leftActor: "bb00", rightActor: "bb" })
const own = [kept, outranked], scheduled = markSaveVectors(42), all = [...own, ...scheduled]

// What each of the nine processes is asked, derived here rather than taken from
// the route: its request and count, the stage and the histories around it.
const plans = new Map()
function plan(v) {
  if (plans.has(v)) return plans.get(v)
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
  const author = (at, actor, key, before, edit) => {
    const h = cuts[key] = markEdit(before, actor, edit)
    add(at, "edit", "edit", before, h, { do: [edit] })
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
  const left = v.left.reduce((h, edit, i) => author(1, a, "left" + i, h, edit), base)
  load(2, b, "base")
  cuts.right = v.right.reduce((h, edit, i) => author(2, b, "right" + i, h, edit), base)
  save(2, "right")
  load(3, b, "right")
  const late = author(3, b, "late", cuts.right, v.late)
  load(4, "ff", "right")
  cuts.joined = [...cuts.right, ...left.slice(base.length)]
  receive(4, "joined", cuts.right, cuts.joined)
  save(4, "joined")
  load(5, a, "joined")
  author(5, a, "next", cuts.joined, v.next)
  save(5, "next")
  load(6, b, "next")
  cuts.merged = [...cuts.next, ...late.slice(cuts.right.length)]
  receive(6, "merged", cuts.next, cuts.merged)
  author(6, b, "last", cuts.merged, v.last)
  save(6, "last")
  load(7, a, "last")
  author(7, a, "fresh", cuts.last, v.fresh)
  save(7, "fresh")
  load(8, "ff", "fresh")
  plans.set(v, { cuts, steps, asked: steps.flat() })
  return plans.get(v)
}

// Synthetic processes, never two at once. A process knows only a file that one
// before it saved and the changes that others exported. Faults replace a reply
// (inject), the change made of an edit (author) or what the candidate reports
// (show). filed is the history that was in its file, and received what arrived
// after that. The first wrong reply of the candidate is noted.
async function run(v, writer, { profile = "mark-saves", carrier = threshold, pack = large, inject = () => {}, author = () => {},
  show = () => {}, offers = () => {}, peers } = {}) {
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
            history = filed = held.get(data)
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
          const honest = markEdit(before, process.actor, request.do[0])
          const tx = role === "candidate" && honest !== before && author({ at, filed, received, before, tx: honest.at(-1), edit: request.do[0] })
          history = tx && tx.hash !== honest.at(-1).hash ? [...before, tx] : honest
          if (history !== honest) wrong ??= { at, call: `delta ${(counts.delta ?? 0) + 1}` }
          for (const tx of history.slice(before.length)) known.set(tx.bytes, tx)
        } else if (op === "inspect") {
          const honest = read(history)
          process.reads.push(spell(history))
          reply = (role === "candidate" && show({ history, filed, received })) || honest
          if (!same(reply, honest)) wrong ??= { at, call: `inspect ${(counts.inspect ?? 0) + 1}` }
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
  const result = await markSaveRoute(peers ?? { candidate: "candidate", rust: "rust", profile }, v, "right-first",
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

// Worked by hand: what each process shows at every step, and each change as its
// begins and ends, its letters, each with the slot it follows, and its deletions.
for (const [v, shown, changes] of [
  [kept, [
    ["a[b|p]c"], ["a[b|p]c", "a[b|p,q][c|q]", "a"], ["a[b|p]c", "a[b|p]cd"], ["a[b|p]cd", 'a[b|l="u",p][c|l="u"]d'], ["a[b|p]cd", "ad"],
    ["ad", "a[N|q]d"], ["a[N|q]d", 'a[N|l="u",q]d', 'a[N|l="u"]d'], ['a[N|l="u"]d', 'a[N|l="u"][F|l="u",q]d'], ['a[N|l="u"][F|l="u",q]d'],
  ], {
    left0: ["7 2@aa [q", "8 4@aa ]+"], left1: ["9 -3@aa", "10 -4@aa"], right0: ["7 4@aa d"], late: ["8 2@aa [l", "9 4@aa ]+"],
    next: ["11 6@aa N"], last: ["12 6@aa [q+", "13 11@bb ]"], fresh: ["14 13@bc F"],
  }],
  [outranked, [
    ["xy"], ["xy", "[xy|b]"], ["xy", "xy"], ["xy", "xy"], ["xy", "[xy|b]"], ["[xy|b]", "[x|b=false][y|b]"],
    ["[x|b=false][y|b]", "[x|b=false][y|b]", "[y|b]"], ["[y|b]", "y"], ["y"],
  ], {
    left0: ["4 _head [b", "5 3@aa ]"], right0: [], late: ["4 _head [b", "5 3@aa ]"],
    next: ["6 _head [b+", "7 2@aa ]"], last: ["8 -2@aa"], fresh: ["9 _head [b+", "10 5@bb ]+"],
  }],
]) test(`hand-worked texts and anchors across six files: ${v.id}`, async () => {
  const spelled = ({ id, action, elem, name, value, expand }) => `${counter(id)} ` + (action === "del" ? "-" + elem
    : `${elem} ${action === "insert" ? value.str : (action === "markBegin" ? "[" + name : "]") + (expand ? "+" : "")}`)
  for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile })
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads), shown)
    for (const [key, expected] of Object.entries(changes)) {
      assert.deepEqual(route.result[key].flatMap(hex => route.known.get(canonical(hex)).ops.map(spelled)), expected, key)
    }
  }
})

test("nine processes get the very files and changes that others returned, in both roles and profiles", async () => {
  for (const v of all) for (const writer of writers) for (const profile of profiles) {
    const route = await run(v, writer, { profile, carrier: distinct, pack: marked }), { processes, saved, result: r } = route
    passed(route)
    assert.deepEqual([r.id, r.order, r.writer, r.reader], [v.id, "right-first", writer, other(writer)])
    assert.deepEqual(processes.map(p => p.role), labels.map((_, at) => roleAt(at, writer)))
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

test("every vector of mark-writes is scheduled first, then others, and a seed changes only its own", async () => {
  const shared = markedWriteInputs(42).length
  assert.deepEqual(scheduled.slice(0, shared), markedWriteInputs(42))
  assert.equal(new Set(all.map(v => v.id)).size, all.length)
  for (const v of scheduled) {
    assert.deepEqual(v.input.map(canonical), v.base.map(tx => tx.bytes))
    assert.deepEqual(v.input.map(typeOf), v.base.map(tx => tx.bytes.length > 512 ? 2 : 1))
  }
  for (const seed of [0, 2 ** 31 - 1]) {
    const some = markSaveVectors(seed), changed = some.filter((v, i) => !same(v, scheduled[i]))
    assert.equal(some.length, scheduled.length)
    assert.ok(changed.length && changed.every(v => v.id.includes(String(seed))), changed.map(v => v.id).join())
    for (const v of changed) for (const writer of writers) passed(await run(v, writer))
  }
})

// Each digest covers the six files, none with a column long enough to compress.
// Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381) saved these very bytes between them,
// whichever of the two was the writer.
const digests = { kept: "af1ccec7e28e15a3", outranked: "4478c91e534f4dc3" }
test("synthetic files are what both pinned products saved", () => {
  const sum = v => createHash("sha256").update(files.map(key => document(plan(v).cuts[key])).join("")).digest("hex").slice(0, 16)
  assert.deepEqual(Object.fromEntries(own.map(v => [v.id, sum(v)])), digests)
})

// Files that are sound, and that mostly look right to anyone who opens them. Only
// the next edit or delivery could tell, so a route must end before either.
const has = (history, id) => history.some(tx => tx.ops.some(op => op.id === id))
const isLate = (v, id) => has(plan(v).cuts.merged, id) && !has(plan(v).cuts.next, id)
const filedFor = { base: () => [], right: c => c.base, joined: c => c.right, next: c => c.joined, last: c => c.next, fresh: c => c.last }
const without = drop => rows => rows.filter(op => op.action === "insert" || !op.mark || !drop(op.mark))
for (const [name, fault, reason, where] of [
  ["marks that show nothing are left out", h => without(id => {
    const { state, marks, spans } = read(h, mark => mark.id !== id)
    return same([state, marks, spans], looks(h))
  }), /count/, { kept: ["joined", "next", "last", "fresh"], outranked: ["last", "fresh"] }],
  ["the mark that arrived late is left out", (h, v) => without(id => isLate(v, id)), /count/, { kept: ["last", "fresh"], outranked: ["last", "fresh"] }],
  ["edges from the last file no longer expand", (h, v, filed) => rows => rows.map(op => has(filed, op.id) ? { ...op, expand: false } : op), /expansion/,
    { kept: ["next", "last", "fresh"], outranked: ["last", "fresh"] }],
  ["edges follow letters that are still shown", () => rows => rows.map(op => {
    let { elem } = op
    for (let row; op.name || op.action === "markEnd" ? (row = rows.find(({ id }) => id === elem))?.links.length : false;) elem = row.elem
    return { ...op, elem }
  }), /element/, { kept: ["joined", "next", "last", "fresh"], outranked: ["last", "fresh"] }],
  ["edges at one place are in the order that they arrived", (h, v) => rows => {
    const at = rows.findIndex(op => op.action === "markBegin" && isLate(v, op.id)), next = rows[at + 1]
    return at >= 0 && next.action === "markBegin" ? rows.with(at, next).with(at + 1, rows[at]) : rows
  }, /expected markBegin/, { kept: ["last", "fresh"] }],
]) test(`reject every save in which ${name}`, async () => {
  const caught = {}
  for (const v of own) for (const [i, key] of files.entries()) {
    const { cuts } = plan(v), at = savedBy[i], wrong = document(cuts[key], { rows: fault(cuts[key], v, filedFor[key](cuts)) })
    if (wrong === document(cuts[key])) continue
    assert.deepEqual([...inspectFile(Buffer.from(wrong, "hex")).broken], [])
    const route = await run(v, writerFor(at), { inject: on(at, "save 1", () => wrong) })
    failedAt(route, "candidate", `${labels[at]}:${key}:witness`)
    assert.match(route.result.error, reason)
    // It is kept as evidence after those before it.
    assert.deepEqual(Object.entries(route.result.saves), files.slice(0, i + 1).map((file, j) => [file, j === i ? wrong : route.saved[j]]))
    caught[v.id] = [...caught[v.id] ?? [], key]
  }
  assert.deepEqual(caught, where)
})

// One operation differs and every later change depends on that, so the rows,
// hashes and heads of a file agree with each other.
function rewritten(history, id, change) {
  const hashes = new Map()
  return history.map(tx => {
    if (!has([tx], id) && !tx.deps.some(hash => hashes.has(hash))) return tx
    const next = transaction({ ...tx, deps: tx.deps.map(hash => hashes.get(hash) ?? hash).sort(), ops: tx.ops.map(op => op.id === id ? { ...op, ...change } : op) })
    hashes.set(tx.hash, next.hash)
    return next
  })
}
test("reject a save of another history that looks just the same", async () => {
  for (const [v, key, id, change] of [
    [kept, "base", "6@aa", { expand: true }], [kept, "right", "6@aa", { expand: true }],
    [kept, "joined", "8@bb", { expand: false }], [kept, "next", "11@bb", { elem: "7@bb" }], [kept, "last", "9@bc", { expand: false }],
    [kept, "last", "13@bc", { elem: "8@bb" }], [kept, "fresh", "12@bc", { expand: false }],
    [outranked, "last", "4@bb", { value: no }], [outranked, "fresh", "10@bb00", { elem: "5@bb00" }],
  ]) {
    const history = plan(v).cuts[key], wrong = rewritten(history, id, change), at = savedBy[files.indexOf(key)]
    assert.deepEqual(looks(wrong), looks(history), `${id} ${key}`)
    assert.notDeepEqual(tips(wrong), tips(history))
    failedAt(await run(v, writerFor(at), { inject: on(at, "save 1", () => document(wrong)) }), "candidate", `${labels[at]}:${key}:witness`)
  }
})

test("an early save that fails, or is no longer the newest, ends the route there", async () => {
  for (const v of own) for (const writer of writers) for (const [i, key] of files.entries()) {
    const at = savedBy[i], role = roleAt(at, writer), stage = `${labels[at]}:${key}`, { cuts } = plan(v)
    for (const [properties, status] of [[{ status: "failed" }, "failed"], [{}, "infrastructure-error"]]) {
      const route = await run(v, writer, { inject: on(at, "save 1", () => { throw Object.assign(Error("save: request rejected"), properties) }) })
      failedAt(route, role, stage + ":save", status)
      assert.deepEqual(Object.keys(route.result.saves), files.slice(0, i))
    }
    for (const stale of files.slice(0, i)) {
      const route = await run(v, writer, { inject: on(at, "save 1", () => document(cuts[stale])) })
      // The right branch of outranked has nothing to add to its base.
      if (cuts[stale].length === cuts[key].length) passed(route)
      else failedAt(route, role, stage + ":witness")
    }
  }
})

test("a save may take 4096 bytes and not one more", async () => {
  // Each block adds five bytes, and each of these columns two if it is compressed.
  const sizes = new Map()
  for (let n = 780; n < 790; n++) for (let count = 0; count < 5; count++) {
    const hex = document(kept.base, { pack: (table, spec, data) => table === "changes" ? spec === 3 ? padded(data, n) : undefined
      : [0x13, 0x15, 0x21, 0x23].slice(0, count).includes(spec) ? deflateRawSync(data) : undefined })
    sizes.set(hex.length / 2, hex)
  }
  for (const size of [4096, 4097]) assert.ok(sizes.has(size))
  passed(await run(kept, "candidate", { inject: on(0, "save 1", () => sizes.get(4096)) }))
  const route = await run(kept, "candidate", { inject: on(0, "save 1", () => sizes.get(4097)) })
  failedAt(route, "candidate", "prepare:base:save")
  assert.deepEqual([route.result.saves, route.result.error], [{}, "document exceeds evidence budget"])
})

test("an edit without effect must not reach the file either", async () => {
  const caught = new Set()
  for (const v of all) for (const { at, name, before, history } of plan(v).asked) {
    const i = savedBy.indexOf(at)
    if (name !== "delta" || before !== history || i < 0 || plan(v).cuts[files[i]] !== history) continue
    const id = `${maxOp(history) + 1}@${actorsOf(v)[at === 5 || at === 7 ? 0 : 1]}`, pair = { object: history[0].ops[0].id, pred: [], expand: false }
    const wrong = [...history, transaction({ actor: actorOf(id), seq: history.filter(tx => tx.actor === actorOf(id)).length + 1, start: counter(id), deps: tips(history), ops: [
      { ...pair, id, action: "markBegin", elem: gap(history, 0), name: "b", value: yes }, { ...pair, id: `${counter(id) + 1}@${actorOf(id)}`, action: "markEnd", elem: id },
    ] })]
    assert.deepEqual(looks(wrong), looks(history))
    failedAt(await run(v, writerFor(at), { inject: on(at, "save 1", () => document(wrong)) }), "candidate", `${labels[at]}:${files[i]}:witness`)
    caught.add(at)
  }
  for (const at of [2, 5, 6]) assert.ok(caught.has(at), labels[at])
})

// Run a candidate with one wrong rule. It fails at its first wrong reply, and if
// it has none then the route passes. Return where it failed, by vector.
async function exposed(faults, vectors) {
  const caught = {}
  for (const v of vectors) for (const writer of writers) {
    const route = await run(v, writer, faults), { wrong, processes } = route
    if (!wrong) {
      passed(route)
      continue
    }
    const step = plan(v).asked.find(({ at, call }) => at === wrong.at && call === wrong.call)
    failedAt(route, "candidate", step.stage)
    assert.equal(processes.at(-1).calls.length, plan(v).steps[wrong.at].indexOf(step) + 1)
    caught[v.id] = [...caught[v.id] ?? [], step.stage]
  }
  return caught
}

// A writer that shows, exports and saves every mark right can still place its own
// next change by edges that it has read wrong.
test("anchors after each load follow the edges that are in the file", () => {
  for (const v of all) for (const { name, before, history, fields: { do: [edit] = [] } } of plan(v).asked) {
    if (name !== "edit" || before === history) continue
    const tx = history.at(-1)
    assert.deepEqual(anchored(before, tx, edit), tx.ops.map(op => op.elem), v.id)
  }
})
const fromFile = { kept: ["merge:last:delta", "next:next:delta"], outranked: ["fresh:fresh:delta"] }
for (const [name, see, where] of [
  ["edges from the file do not expand", p => slot => has(p.filed, slot.id) ? { ...slot, expand: false } : slot, fromFile],
  ["edges from the file are not seen", p => slot => has(p.filed, slot.id) ? undefined : slot, fromFile],
  ["delivered edges do not expand", p => slot => has(p.received, slot.id) ? { ...slot, expand: false } : slot, { kept: ["merge:last:delta"], outranked: [] }],
  ["delivered edges are not seen", p => slot => has(p.received, slot.id) ? undefined : slot, { kept: [], outranked: [] }],
]) test(`reject a change placed as if ${name}`, async () => {
  const author = p => {
    const elems = anchored(p.before, p.tx, p.edit, see(p))
    return transaction({ ...p.tx, ops: p.tx.ops.map((op, i) => ({ ...op, elem: elems[i] })) })
  }
  const { kept = [], outranked = [], ...others } = await exposed({ author }, all)
  assert.deepEqual({ kept, outranked }, where)
  assert.ok(Object.values(others).flat().includes("merge:last:delta"))
})

// An actor and its counts have to come from the file, as nothing else says where
// it stopped. Its own last change is not always the newest.
const resumed = { 3: "late", 5: "next", 6: "last", 7: "fresh" }
const mine = ({ before, tx }) => before.filter(({ actor }) => actor === tx.actor)
for (const [name, change, where] of [
  ["it takes a new actor", () => ({ actor: "ff", seq: 1 }), { kept: ["late", "next", "last", "fresh"], outranked: ["late", "next", "last", "fresh"] }],
  ["its sequence starts again", () => ({ seq: 1 }), { kept: ["late", "next", "last", "fresh"], outranked: ["next", "last", "fresh"] }],
  ["its sequence repeats its last", ({ tx }) => ({ seq: Math.max(1, tx.seq - 1) }), { kept: ["late", "next", "last", "fresh"], outranked: ["next", "last", "fresh"] }],
  ["it repeats the last operation number", ({ tx }) => ({ start: tx.start - 1 }), { kept: ["late", "next", "last", "fresh"], outranked: ["late", "next", "last", "fresh"] }],
  ["it counts from its own last operation", p => ({ start: maxOp(mine(p)) + 1 }), { kept: ["last", "fresh"], outranked: ["late", "last", "fresh"] }],
  ["it counts from the last letter", ({ before }) => ({ start: Math.max(...slotsOf(before).filter(slot => slot.action === "insert").map(({ id }) => counter(id))) + 1 }), { kept: ["next", "fresh"], outranked: ["next", "last", "fresh"] }],
  ["it depends on its own last change", p => ({ deps: mine(p).slice(-1).map(({ hash }) => hash) }), { kept: ["next", "last", "fresh"], outranked: ["late", "last", "fresh"] }],
  ["it has lost one of two heads", ({ tx }) => ({ deps: tx.deps.slice(-1) }), { kept: ["next", "last"], outranked: ["last"] }],
]) test(`reject a resumed author if ${name}`, async () => {
  const caught = { kept: [], outranked: [] }
  for (const v of own) for (const [at, key] of Object.entries(resumed)) {
    const route = await run(v, writerFor(+at), { author: p => p.at === +at ? reissue(p.tx, change(p)) : undefined })
    if (!route.wrong) {
      passed(route)
      continue
    }
    failedAt(route, "candidate", `${labels[at]}:${key}:delta`)
    caught[v.id].push(key)
  }
  assert.deepEqual(caught, where)
})

// Exports and files stay right, so only the two formatting reports can expose
// how a delayed mark was taken in.
function knew(history, id, other) {
  const open = [history.find(tx => has([tx], id))], seen = new Set(open)
  for (const tx of open) for (const before of history) if (tx.deps.includes(before.hash) && !seen.has(before)) {
    seen.add(before)
    open.push(before)
  }
  return has([...seen], other)
}
for (const [name, covers, later, where] of [
  ["a delivered mark is not shown", p => mark => !has(p.received, mark.id), , { kept: ["merge:merged:inspect"], outranked: ["join:joined:inspect"] }],
  ["a delivered mark covers only what its author knew", p => (mark, slot) => !has(p.received, mark.id) || knew(p.history, mark.id, slot.id), , { kept: ["merge:merged:inspect"] }],
  ["the mark that arrives last wins", () => undefined, p => (a, b) => has(p.received, a.id) - has(p.received, b.id) || order(a, b), { outranked: ["merge:merged:inspect"] }],
  ["a mark over nothing is not read from a file", p => mark => !has(p.filed, mark.id) || slotsOf(p.filed).some((slot, i, slots) => slot.shown &&
    slots.findIndex(({ id }) => id === mark.id) < i && i < slots.findLastIndex(other => other.mark === mark.id)), , { kept: ["next:next:inspect"] }],
]) for (const field of ["marks", "spans"]) test(`reject ${field} in which ${name}`, async () => {
  const show = p => ({ ...read(p.history), [field]: read(p.history, covers(p), later?.(p))[field] })
  const caught = await exposed({ show }, own)
  assert.deepEqual(caught, where)
})

test("a change that differs in one hidden edge is found in every export and goes no further", async () => {
  for (const [id, edge] of [["9@bc", "late"], ["8@bb", "left"]]) {
    const tx = plan(kept).cuts.fresh.find(tx => has([tx], id)), [wrong] = rewritten([tx], id, { expand: false }), exports = []
    for (const { at, name, call, stage, before, history } of plan(kept).asked) {
      if (!(name === "changes" ? history : name === "delta" ? history.slice(before.length) : []).includes(tx)) continue
      exports.push(stage)
      for (const form of [wrong.bytes, packed(wrong.bytes)]) {
        const route = await run(kept, writerFor(at), { inject: on(at, call, p => p.reply.map(hex => canonical(hex) === tx.bytes ? form : hex)) })
        failedAt(route, "candidate", stage)
        assert.ok(!route.processes.some(p => p.delivered.includes(form)))
      }
    }
    assert.deepEqual([exports[0], exports.at(-1)], [edge === "late" ? "late:late:delta" : "left:left0:delta", "return:fresh:changes"])
  }
})

const split = (role, change = {}) => ({ ...change, inject: p => p.role === role && p.name === "inspect" ? { ...p.reply, marks: Object.fromEntries(
  Object.entries(p.reply.marks).map(([path, list]) => [path, list.flatMap(m => Array.from({ length: m.end - m.start }, (_, i) => ({ ...m, start: m.start + i, end: m.start + i + 1 })))])) } : undefined })
test("every display reports both marks and spans, even if there are none", async () => {
  let faults = 0
  for (const v of own) for (const { at, name, call, stage, history } of plan(v).asked) {
    if (name !== "inspect") continue
    const honest = read(history), [path] = Object.keys(honest.objects)
    for (const change of [{ marks: undefined }, { spans: undefined }, { spans: { [path]: [{ text: "z" }] } },
      { marks: Object.keys(honest.marks).length ? {} : { [path]: [{ name: "b", start: 0, end: 1, value: yes }] } }]) {
      for (const writer of writers) {
        const route = await run(v, writer, { inject: on(at, call, p => clone({ ...p.reply, ...change })) })
        failedAt(route, roleAt(at, writer), stage)
        assert.match(route.result.error, /\$\/(marks|spans)/)
        faults++
      }
    }
  }
  assert.equal(faults, (18 + 17) * 8)
})
test("only a general peer may split ranges, on either side", async () => {
  // General editing without files leaves a candidate in the narrow profile.
  const mixed = { offers: role => role === "candidate" ? [...core.slice(0, -1), ...narrow] : undefined }
  for (const v of own) for (const writer of writers) {
    passed(await run(v, writer, split("rust")))
    passed(await run(v, writer, split("candidate", { profile: "core" })))
    passed(await run(v, writer, mixed))
  }
  for (const writer of writers) for (const change of [{}, mixed]) {
    const route = await run(kept, writer, split("candidate", change))
    failedAt(route, "candidate", writer === "candidate" ? "late:late:inspect" : "left:left0:inspect")
    assert.match(route.result.error, /\$\/marks/)
  }
})

const partial = all => all.map(c => all.filter(x => x !== c))
const ineligible = [[], ...partial(narrow), ...partial(core), narrow.with(4, "root-text-mark-saves@2"), ["root-text-splices@1", "root-text-documents@1", ...narrow.slice(0, 3)]]
test("each of the nine processes must offer the profile that was scheduled", async () => {
  const offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const [at, label] of labels.entries()) for (const writer of writers) {
    const role = roleAt(at, writer), refused = role === "rust" ? [narrow, ...ineligible] : [core, ...ineligible]
    for (const caps of refused) failedAt(await run(kept, writer, offer(role, caps, at)), role, label + ":hello")
  }
  failedAt(await run(kept, "candidate", { profile: "core", ...offer("candidate", narrow) }), "candidate", "prepare:hello")
  for (const caps of partial(core)) passed(await run(kept, "candidate", offer("candidate", [...caps, ...narrow])))
  for (const caps of [narrow, ...partial(narrow)]) passed(await run(kept, "candidate", { profile: "core", ...offer("candidate", [...core, ...caps]) }))
})

const hello = (capabilities, version = "1") => JSON.stringify({ ok: { protocol: 2, version, capabilities } })
const answering = (...args) => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(...args))})); process.stdin.resume()`] })
test("an incomplete profile is unsupported and passes nothing", async () => {
  for (const capabilities of ineligible) {
    const report = await markSaves("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["mark-saves", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await markSaves("control", answering(narrow, "2"), 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
})

test("the command never passes a writer without files and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "mark-saves-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 3)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "mark-saves", ...args], { encoding: "utf8", maxBuffer: 2 ** 26, cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "mark-saves", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, clone(markSaveVectors(7)))
    assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex"))
    for (const args of [[], [...common, "--count", "2"], [...common, "--seed", "-1"]]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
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
    const recorded = await run(kept, writer, { carrier: distinct, pack: marked })
    const live = broken => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken])])] }
      }
      return run(kept, writer, { peers: { candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "mark-saves" } })
    }
    assert.deepEqual((await live()).result, recorded.result)
    // The late author and the last process save nothing that could tell.
    for (const at of [3, 8]) {
      const { result: r } = await live(at)
      assert.deepEqual([r.status, r.stage], ["failed", `${roleAt(at, writer)}:${labels[at]}:exit`])
    }
  }
})
