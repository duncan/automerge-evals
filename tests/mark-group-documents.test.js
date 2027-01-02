import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { changeBody, inspectFile } from "../runner/format.js"
import { markGroupDocumentRoute, markGroupDocuments, markGroupDocumentVectors } from "../runner/mark-group-documents.js"
import { markedGroupInputs } from "../runner/mark-groups.js"
import { validate } from "../runner/schema.js"

// What is new when authors of mixed groups resume from files. A file has the rows
// of a change in the order of the text, among those of others, and no row for a
// deletion. The marks, letters and deletions of a group have to be put back in the
// order in which it made them, and its later edits meet edges from the file as
// well as its own. tests/mark-groups.test.js has the finer controls of groups,
// tests/mark-saves.test.js those of edges in files, and
// tests/text-group-documents.test.js those of deletions in files.
const core = ["core@1", "text@1", "marks@1", "spans@1", "changes@1", "conflicts@1", "binary@1"]
const narrow = ["read", "splices", "writes", "groups", "documents", "group-documents"].map(c => `root-text-mark-${c}@1`)
const offered = { core, "mark-group-documents": narrow }, profiles = Object.keys(offered)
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
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)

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
const tagged = (table, spec, data, at) => table === "changes" && spec === 3 ? padded(data, at + 1) : large(table, spec, data)

const counter = id => Number(id.split("@")[0]), actorOf = id => id.split("@")[1]
const order = (a, b) => counter(a.id) - counter(b.id) || (actorOf(a.id) < actorOf(b.id) ? -1 : actorOf(a.id) > actorOf(b.id) ? 1 : 0)
const end = tx => tx.start + tx.ops.length - 1, maxOp = history => Math.max(0, ...history.map(end))
const isDeletion = ({ action }) => action === "del", isLetter = ({ action }) => action === "insert", isEdge = ({ action }) => action.startsWith("mark")
const beginOf = op => op.action === "markEnd" ? `${counter(op.id) - 1}@${actorOf(op.id)}` : op.id
function tips(history) {
  const named = new Set(history.flatMap(tx => tx.deps))
  return history.map(tx => tx.hash).filter(hash => !named.has(hash)).sort()
}
// The heads name a history in any order, and so whatever follows from it alone.
const name = history => tips(history).join(), same = (a, b) => name(a) === name(b)
function remember(make) {
  const known = new Map()
  return (history, ...rest) => {
    const key = JSON.stringify([name(history), ...rest])
    if (!known.has(key)) known.set(key, make(history, ...rest))
    return known.get(key)
  }
}

// A change with its operations named outright.
const metadata = value => value?.str !== undefined ? Buffer.byteLength(value.str) * 16 + 6 : value?.bool === undefined ? 0 : value.bool ? 2 : 1
function transaction({ actor, seq, start, deps, ops }) {
  const others = [...new Set(ops.flatMap(op => [op.object, op.elem]).filter(id => id?.includes("@")).map(actorOf))].filter(a => a !== actor).sort()
  const ref = id => id === "_head" ? [null, 0] : [[actor, ...others].indexOf(actorOf(id)), counter(id)]
  const body = changeBody(ops.map(op => {
    if (op.action === "makeText") return { key: op.key, action: 4, meta: 0 }
    const row = { obj: ref(op.object), elem: ref(op.elem), links: op.pred.map(ref) }
    if (isDeletion(op)) return { ...row, action: 3, meta: 0 }
    const scalar = { ...row, insert: true, meta: metadata(op.value), value: Buffer.from(op.value?.str ?? "").toString("hex") }
    return isLetter(op) ? { ...scalar, action: 1 } : { ...scalar, action: 7, expand: op.expand, ...(op.action === "markBegin" && { name: op.name }) }
  }), { actor, seq, start, deps, others })
  return { actor, seq, start, deps, ops, hash: digest(1, body).toString("hex"), bytes: frame(1, body) }
}
// Rows of one new change. A number stands for the row at that index.
function append(history, actor, rows, change = {}) {
  const fields = { actor, seq: history.filter(tx => tx.actor === actor).length + 1, start: maxOp(history) + 1, deps: tips(history), ...change }
  const ops = rows.map((row, i) => {
    const elem = typeof row.elem === "number" ? `${fields.start + row.elem}@${fields.actor}` : row.elem
    return { object: "1@aa", ...row, id: `${fields.start + i}@${fields.actor}`, elem, pred: isDeletion(row) ? [elem] : [] }
  })
  return [...history, transaction({ ...fields, ops })]
}

// Every slot of the text with its deletions, by visiting the tree of insertions
// from the greatest ID down. Written apart from the runner's model.
const slotsOf = remember(history => {
  const ops = history.flatMap(tx => tx.ops), slots = [], open = []
  const children = Map.groupBy(ops.filter(op => isLetter(op) || isEdge(op)), op => op.elem), gone = Map.groupBy(ops.filter(isDeletion), op => op.elem)
  const visit = elem => open.push(...(children.get(elem) ?? []).sort(order))
  for (visit("_head"); open.length; visit(slots.at(-1).id)) slots.push(open.pop())
  return slots.map(op => ({ ...op, links: (gone.get(op.id) ?? []).sort(order).map(({ id }) => id), shown: isLetter(op) && !gone.has(op.id), mark: beginOf(op) }))
})
const shownIn = history => slotsOf(history).filter(slot => slot.shown)

// The pinned gap. Follow the last begin that expands or end that does not, unless
// it is within a mark that is passed over: one that expands at its begin and has
// both edges in the gap. A mark that begins in one passed over, and ends after
// it, is not passed over itself. A stale writer does not see some of the edges,
// or follows a letter that it has erased.
function gap(history, index, { unseen = () => false, erased = () => false } = {}) {
  const slots = slotsOf(history), shown = shownIn(history), at = slot => slot ? slots.indexOf(slot) : -1
  const between = slots.slice(at(shown[index - 1]) + 1, index < shown.length ? at(shown[index]) : slots.length)
  const edges = between.filter(slot => isEdge(slot) && !unseen(slot))
  const whole = edges.flatMap((slot, i) => {
    const last = edges.findLastIndex(({ mark }) => mark === slot.mark)
    return slot.action === "markBegin" && slot.expand && last > i ? [[i, last]] : []
  })
  const passed = ([from, to]) => !whole.some(others => others[0] < from && from < others[1] && others[1] < to && passed(others))
  const closed = whole.filter(passed)
  const stops = edges.filter((slot, i) => slot.expand === (slot.action === "markBegin") && !closed.some(([from, to]) => from <= i && i <= to))
  return (between.findLast(slot => isLetter(slot) && erased(slot)) ?? stops.at(-1) ?? shown[index - 1])?.id ?? "_head"
}
// One edit as a change of its own, in the text as it is by then.
function single(history, actor, [action, [key], from, to, ...rest], stale) {
  assert.equal(key, history[0].ops[0].key)
  const shown = shownIn(history)
  let rows = []
  if (action === "splice") {
    assert.ok(from >= 0 && to >= 0 && from + to <= shown.length)
    rows = [...[...rest[0]].map((str, i) => ({ action: "insert", elem: i ? i - 1 : gap(history, from, stale), value: { str } })),
      ...shown.slice(from, from + to).map(({ id }) => ({ action: "del", elem: id }))]
  } else {
    assert.ok(["mark", "unmark"].includes(action) && from >= 0 && from <= to && to <= shown.length)
    const [name, value, flag] = action === "mark" ? rest : [rest[0], { null: null }, rest[1]]
    const before = flag === "before" || flag === "both", after = flag === "after" || flag === "both"
    if (from < to || before || after) rows = [{ action: "markBegin", elem: gap(history, from, stale), name, value, expand: before },
      { action: "markEnd", elem: from === to ? 0 : gap(history, to, stale), expand: after }]
  }
  return rows.length ? append(history, actor, rows) : history
}
// Regroup single edits. They number the same operations, and only their changes
// are replaced by one. This is not how the runner's model stages a group.
function make(history, actor, group, stale = () => undefined) {
  const start = maxOp(history) + 1, staged = group.reduce((all, edit, i) => single(all, actor, edit, stale(i)), history)
  const rows = staged.slice(history.length).flatMap(tx => tx.ops).map(({ id, object, pred, elem, ...row }) =>
    ({ ...row, elem: actorOf(elem) === actor && counter(elem) >= start ? counter(elem) - start : elem }))
  return rows.length ? append(history, actor, rows) : history
}
// What a group adds does not depend on the order of the history before it either.
const added = remember((history, actor, group) => make(history, actor, group).slice(history.length))
const write = (history, actor, group) => added(history, actor, group).length ? [...history, ...added(history, actor, group)] : history

// What a history shows, by asking of each letter which marks lie around it. A
// fault leaves marks out, decides between two of one name, or pairs their edges.
const none = { null: null }
const pairOf = op => [op.id, `${counter(op.id) + 1}@${actorOf(op.id)}`]
function look(history, covers = () => true, later = order, endOf = op => pairOf(op)[1]) {
  const [text] = history[0].ops, slots = slotsOf(history), place = new Map(slots.map(({ id }, i) => [id, i])), ranges = [], runs = []
  const marks = slots.filter(slot => slot.action === "markBegin").sort(later)
    .map(slot => [slot, place.get(slot.id), place.get(endOf(slot))])
  let before
  for (const [at, slot] of shownIn(history).entries()) {
    const i = place.get(slot.id), winners = new Map(marks.filter(([mark, from, to]) => from < i && i < to && covers(mark, slot)).map(([{ name, value }]) => [name, value]))
    const shown = Object.fromEntries([...winners].filter(([, value]) => !equal(value, none)).sort(([a], [b]) => a < b ? -1 : 1))
    for (const [name, value] of Object.entries(shown)) {
      const last = ranges.findLast(range => range.name === name)
      if (last?.end === at && equal(last.value, value)) last.end++
      else ranges.push({ name, start: at, end: at + 1, value })
    }
    if (before && equal(before, shown)) runs.at(-1).text += slot.value.str
    else runs.push({ text: slot.value.str, ...(Object.keys(shown).length && { marks: shown }) })
    before = shown
  }
  const pointer = "/" + text.key.replaceAll("~", "~0").replaceAll("/", "~1"), report = list => list.length ? { [pointer]: list } : {}
  return {
    state: { [text.key]: { text: runs.map(run => run.text).join("") } }, objects: { [pointer]: text.id }, conflicts: {}, heads: tips(history),
    graph: Object.fromEntries(history.map(tx => [tx.hash, tx.deps])), actors: Object.fromEntries(history.map(tx => [tx.hash, tx.actor])),
    marks: report(ranges), spans: report(runs),
  }
}
const seen = remember(history => look(history))
const spansOf = history => Object.values(seen(history).spans)[0] ?? []
const looksLike = (a, b) => equal(spansOf(a), spansOf(b))
// Plain text, and [text|name,name=value] for what is marked.
const spell = history => spansOf(history).map(({ text, marks }) => marks ? `[${text}|${Object.entries(marks)
  .map(([name, value]) => name + (value.bool ? "" : "=" + JSON.stringify(Object.values(value)[0]))).join()}]` : text).join("")

// Put changes together otherwise. Each becomes any number of parts, and what
// followed something that is left out follows what that did. Everything later
// depends on the result, so rows, IDs, hashes and heads still agree.
function remake(history, parts) {
  const ids = new Map(), hashes = new Map(), counts = {}, id = old => ids.get(old) ?? old
  return history.flatMap(tx => {
    const made = [], list = parts(tx), kept = new Set(list.flatMap(({ ops }) => ops))
    for (const { ops, start } of list) ops.forEach((op, i) => ids.set(op.id, `${start + i}@${tx.actor}`))
    for (const op of tx.ops) if (!kept.has(op)) ids.set(op.id, id(op.elem))
    for (const { ops, start } of list) {
      const seq = counts[tx.actor] = (counts[tx.actor] ?? 0) + 1, deps = made.length ? [made.at(-1).hash] : tx.deps.map(hash => hashes.get(hash)).sort()
      made.push(transaction({ ...tx, seq, start, deps, ops: ops.map(op => ({ ...op, id: id(op.id), elem: op.elem && id(op.elem), pred: op.pred.map(id) })) }))
    }
    hashes.set(tx.hash, made.at(-1).hash)
    return made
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
const ulebs = values => rle(values, leb), strings = values => rle(values, s => sized(Buffer.from(s)))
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
  const rows = edit(rowsOf(history)), ids = rows.map(op => ref(op.id)), objects = rows.map(op => ref(op.object)), elems = rows.map(op => ref(op.elem))
  const links = rows.flatMap(op => op.links.map(ref)), position = hash => history.findIndex(tx => tx.hash === hash)
  const tables = Object.entries({ changes: [
    [0x01, ulebs(history.map(tx => actors.indexOf(tx.actor)))], [0x03, deltas(history.map(tx => tx.seq))],
    [0x13, deltas(history.map(tx => last(tx)))], [0x23, deltas(history.map(() => 0))],
    [0x40, ulebs(history.map(tx => tx.deps.length))], [0x43, deltas(history.flatMap(tx => tx.deps.map(position)))], [0x56, ulebs(history.map(() => 7))],
  ], operations: [
    [0x01, some(objects.map(o => o[0]), ulebs)], [0x02, some(objects.map(o => o[1]), ulebs)],
    [0x11, some(elems.map(e => e[0]), ulebs)], [0x13, some(elems.map(e => e[1]), deltas)],
    [0x15, strings(rows.map(op => op.key ?? null))], [0x21, ulebs(ids.map(o => o[0]))], [0x23, deltas(ids.map(o => o[1]))],
    [0x34, flags(rows.map(op => isLetter(op) || isEdge(op)))], [0x42, ulebs(rows.map(op => ({ makeText: 4, insert: 1, del: 3 })[op.action] ?? 7))],
    [0x56, ulebs(rows.map(op => metadata(op.value)))], [0x57, cat(...rows.map(op => op.value?.str ?? ""))],
    [0x80, ulebs(rows.map(op => op.links.length))], [0x81, ulebs(links.map(l => l[0]))], [0x83, deltas(links.map(l => l[1]))],
    [0x94, rows.some(op => op.expand) ? flags(rows.map(op => !!op.expand)) : []], [0xa5, some(rows.map(op => op.name ?? null), strings)],
  ] }).map(([table, columns]) => columns.filter(([, data]) => data.length).map(([spec, data]) => {
    const small = pack(table, spec, data, at)
    return small ? [spec | 8, small] : [spec, data]
  }))
  return frame(0, cat(leb(actors.length), ...actors.map(a => sized(Buffer.from(a, "hex"))), leb(heads.length), ...heads.map(h => Buffer.from(h, "hex")),
    ...tables.flatMap(columns => [leb(columns.length), ...columns.flatMap(([spec, data]) => [leb(spec), leb(data.length)])]),
    ...tables.flat().map(([, data]) => data), ...heads.map(position).map(leb)))
}

// Vectors worked by hand. Letters are numbered from 2 by aa, and one more change
// by aa has the marks of the base, given with their anchors.
const yes = { bool: true }, no = { bool: false }, str = s => ({ str: s })
const mark = (start, end, name, expand, value = yes) => ["mark", start, end, name, value, expand]
const unmark = (start, end, name, expand) => ["unmark", start, end, name, expand]
const splice = (index, count, insert) => ["splice", index, count, insert]
function vector(id, key, text, marks, { left, right, ...single }, actors = {}) {
  const on = group => group.map(([action, ...rest]) => [action, [key], ...rest])
  const made = append([], "aa", [{ action: "makeText", object: "_root", key },
    ...[...text].map((str, i) => ({ action: "insert", elem: i ? `${i + 1}@aa` : "_head", value: { str } }))])
  const base = append(made, "aa", marks.flatMap(([from, to, name, before, after, value = yes]) =>
    [{ action: "markBegin", elem: from, name, value, expand: before }, { action: "markEnd", elem: to, expand: after }]))
  return { id, ...actors, base, input: base.map(tx => threshold(tx.bytes)), left: left.map(on), right: right.map(on),
    ...Object.fromEntries(Object.entries(single).map(([label, group]) => [label, on(group)])) }
}
// Two marks of one change cross in the base. Both branches erase the letter where
// they do, left before it types and right at the very end. left also erases the
// letter that it marked. N, typed last in its group, follows an edge that has come
// through three files, and is inside a mark that the group has just made.
const crossed = vector("crossed", "a~", "abc", [["_head", "3@aa", "b", false, true], ["2@aa", "4@aa", "l", false, false, str("u")]], {
  left: [[splice(1, 1, ""), splice(1, 0, "xy"), mark(1, 2, "i", "both"), splice(1, 1, "")]],
  right: [[mark(2, 3, "i", "before"), splice(2, 0, "Y"), splice(1, 1, "")]],
  late: [unmark(0, 2, "b", "none"), splice(1, 0, "L?"), splice(2, 1, "")],
  next: [splice(2, 1, ""), mark(1, 3, "b", "none"), mark(1, 2, "b", "after", str("r")), splice(2, 0, "N")],
  last: [mark(1, 3, "l", "none", no), mark(1, 4, "l", "both", str("w")), splice(1, 2, ""), splice(1, 0, "C")],
  fresh: [mark(1, 2, "k", "after"), splice(0, 2, ""), unmark(0, 1, "l", "both"), splice(0, 0, "F")],
})
// right is a change without any row, and the file then has a mark over nothing.
// late and next write nothing, the latter with two heads to keep.
const quiet = vector("quiet", "t", "xy", [["_head", "2@aa", "m", true, true]], {
  left: [[splice(0, 0, ""), mark(1, 1, "m", "none")], [mark(1, 1, "n", "after"), splice(1, 0, "p"), splice(1, 1, "")]],
  right: [[splice(1, 1, ""), splice(0, 1, "")]], late: [unmark(0, 0, "m", "none"), splice(0, 0, "")], next: [splice(0, 0, ""), mark(0, 0, "n", "none")],
  last: [splice(0, 0, "q"), mark(0, 1, "m", "none"), splice(0, 1, ""), splice(0, 0, "o")], fresh: [mark(0, 1, "m", "after"), unmark(0, 1, "m", "none")],
}, { leftActor: "bb00", rightActor: "bb" })
const own = [crossed, quiet], scheduled = markGroupDocumentVectors(42), all = [...own, ...scheduled]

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
async function run(v, writer, { profile = "mark-group-documents", carrier = threshold, pack = large, inject = () => {}, read = h => h,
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
          history = (role === "candidate" && author({ at, before, history: honest, actor: process.actor, group: request.do, filed, received })) || honest
          if (!same(history, honest)) wrong ??= { at, call: `delta ${(counts.delta ?? 0) + 1}`, split: history.length !== honest.length }
          for (const tx of history.slice(before.length)) known.set(tx.bytes, tx)
        } else if (op === "inspect") {
          const honest = seen(history)
          process.reads.push(spell(history))
          reply = (role === "candidate" && show({ history, filed, received })) || honest
          if (!equal(reply, honest)) wrong ??= { at, call: `inspect ${(counts.inspect ?? 0) + 1}` }
          reply = clone(reply)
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
  const result = await markGroupDocumentRoute(peers ?? { candidate: "candidate", rust: "rust", profile }, v, "right-first",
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
const spelledRow = ({ action, elem, name, value, expand }) => action === "del" ? "-" + elem
  : `${elem} ${action === "insert" ? value.str : (action === "markBegin" ? "[" + name : "]") + (expand ? "+" : "")}`
const spelled = ({ actor, seq, start, ops }) => `${actor} ${seq} ${start}: ` + ops.map(spelledRow).join(", ")

// Worked by hand: what each process shows at every step, and each change as its
// actor, sequence number and first operation, then its begins and ends, its
// letters, each with the slot it follows, and its deletions.
for (const [v, shown, changes] of [
  [crossed, [
    ['[a|b][b|b,l="u"][c|l="u"]'], ['[a|b][b|b,l="u"][c|l="u"]', '[ay|b][c|l="u"]'], ['[a|b][b|b,l="u"][c|l="u"]', '[a|b][Y|b,i,l="u"][c|i,l="u"]'],
    ['[a|b][Y|b,i,l="u"][c|i,l="u"]', 'a[LYc|i,l="u"]'], ['[a|b][Y|b,i,l="u"][c|i,l="u"]', '[ay|b][Y|b,i,l="u"][c|i,l="u"]'],
    ['[ay|b][Y|b,i,l="u"][c|i,l="u"]', '[a|b][y|b="r"][N|b="r",i,l="u"][c|b,i,l="u"]'],
    ['[a|b][y|b="r"][N|b="r",i,l="u"][c|b,i,l="u"]', 'a[y|b="r"][N|b="r",i,l="u"][Lc|b,i,l="u"]', 'a[C|b="r",i,l="w"][L|b,i,l="w"][c|b,i,l="u"]'],
    ['a[C|b="r",i,l="w"][L|b,i,l="w"][c|b,i,l="u"]', '[F|b="r",i][L|b,i][c|b,i,l="u"]'], ['[F|b="r",i][L|b,i][c|b,i,l="u"]'],
  ], {
    left0: "bb 1 9: -3@aa, 2@aa x, 10@bb y, 2@aa [i+, 10@bb ]+, -10@bb", right0: "bc 1 9: 3@aa [i+, 8@aa ], 9@bc Y, -3@aa",
    late: "bc 2 13: _head [b, 11@bc ], 9@bc L, 15@bc ?, -16@bc", next: "bb 2 15: -11@bc, 2@aa [b, 10@bc ], 2@aa [b, 9@bc ]+, 9@bc N",
    last: "bc 3 21: 2@aa [l, 20@bb ], 2@aa [l+, 14@bc ]+, -11@bb, -20@bb, 22@bc C",
    fresh: "bb 3 28: 22@bc [k, 27@bc ]+, -2@aa, -27@bc, 22@bc [l+, 14@bc ]+, 32@bb F",
  }],
  [quiet, [["[x|m]y"], ["[x|m]y", "[x|m]y", "[x|m]y"], ["[x|m]y", ""], ["", ""], ["", ""], ["", ""], ["", "", "o"], ["o", "o"], ["o"]], {
    left0: "", left1: "bb00 1 6: 2@aa [n, 6@bb00 ]+, 2@aa p, -8@bb00", right0: "bb 1 6: -3@aa, -2@aa", late: "", next: "",
    last: "bb 2 10: _head q, _head [m, 10@bb ], -10@bb, 12@bb o", fresh: "bb00 2 15: 12@bb [m, 14@bb ]+, 12@bb [m, 14@bb ]",
  }],
]) test(`hand-worked groups and what they show across six files: ${v.id}`, async () => {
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
    const route = await run(v, writer, { profile, carrier: distinct, pack: tagged }), { processes, saved, result: r } = route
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

test("every vector of mark-groups is scheduled first, then others, and a seed changes only its own", async () => {
  const shared = markedGroupInputs(42)
  assert.deepEqual(scheduled.slice(0, shared.length), shared)
  assert.ok(scheduled.length > shared.length)
  assert.equal(new Set(all.map(v => v.id)).size, all.length)
  for (const v of scheduled) {
    assert.deepEqual(v.input.map(canonical), v.base.map(tx => tx.bytes), v.id)
    assert.deepEqual(v.input.map(typeOf), v.base.map(tx => tx.bytes.length > 512 ? 2 : 1), v.id)
    for (const { fields: { do: group } } of plan(v).asked) assert.ok(!group || group.length >= 1 && group.length <= 16, v.id)
  }
  for (const seed of [0, 2 ** 31 - 1]) {
    const some = markGroupDocumentVectors(seed), changed = some.filter((v, i) => !equal(v, scheduled[i]))
    assert.equal(some.length, scheduled.length)
    assert.ok(changed.length && changed.every(v => v.id.includes(String(seed))), changed.map(v => v.id).join())
    for (const v of changed) for (const writer of writers) passed(await run(v, writer))
  }
})

// Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381) saved these very bytes between them,
// whichever of the two was the writer. Each digest covers the six files.
const pinned = { crossed: "048636a03b2342cf", quiet: "4233ea4e605beb8a" }
// The rows of the last file by hand, each with its deletions. Every edge of the
// five groups before it is there, but not in the order that it was made.
const rows = {
  crossed: ["1@aa", "13@bc _head [b", "5@aa _head [b", "2@aa _head a", "23@bc 2@aa [l+", "21@bc 2@aa [l", "18@bb 2@aa [b", "16@bb 2@aa [b", "12@bb 2@aa [i+",
    "10@bb 2@aa x < 14@bb", "13@bb 10@bb ]+", "11@bb 10@bb y < 25@bc", "7@aa 2@aa [l", "3@aa 2@aa b < 9@bb 12@bc", "9@bc 3@aa [i+", "20@bb 9@bc N < 26@bc",
    "22@bc 20@bb ]", "27@bc 22@bc C", "19@bb 9@bc ]+", "15@bc 9@bc L", "16@bc 15@bc ? < 17@bc", "11@bc 9@bc Y < 15@bb", "14@bc 11@bc ]", "24@bc 14@bc ]+",
    "6@aa 3@aa ]+", "4@aa 3@aa c", "8@aa 4@aa ]", "10@bc 8@aa ]", "17@bb 10@bc ]"],
  quiet: ["1@aa", "11@bb _head [m", "10@bb _head q < 13@bb", "12@bb 10@bb ]", "14@bb 12@bb o", "4@aa _head [m+", "2@aa _head x < 7@bb", "8@bb00 2@aa p < 9@bb00",
    "6@bb00 2@aa [n", "7@bb00 6@bb00 ]+", "5@aa 2@aa ]+", "3@aa 2@aa y < 6@bb"],
}
test("synthetic files are what both pinned products saved, and hold the rows worked by hand", () => {
  for (const v of own) {
    const { cuts } = plan(v), row = op => [op.id, ...op.elem ? [spelledRow(op)] : [], ...op.links.length ? ["<", ...op.links] : []].join(" ")
    assert.equal(createHash("sha256").update(files.map(key => document(cuts[key])).join("")).digest("hex").slice(0, 16), pinned[v.id])
    assert.deepEqual(rowsOf(cuts.last).map(row), rows[v.id])
  }
})

// What the faults below rely on: changes that no run of rows shows whole.
const owners = remember(history => new Map(history.flatMap(tx => tx.ops.map(op => [op.id, tx]))))
const changeOf = (history, id) => owners(history).get(id)
const erasedIn = tx => new Set(tx.ops.filter(op => isDeletion(op) && tx.ops.some(({ id }) => id === op.elem)).map(op => op.elem))
const marksIn = tx => tx.ops.filter(op => op.action === "markBegin")
// The begins of a change with the places of both of their edges in the text.
function placed(history, tx) {
  const at = new Map(slotsOf(history).map(({ id }, i) => [id, i]))
  return marksIn(tx).map(op => ({ op, from: at.get(op.id), to: at.get(pairOf(op)[1]) }))
}
const crossing = list => list.some(a => list.some(b => a.from < b.from && b.from < a.to && a.to < b.to))
test("files hold groups with deletions among marks, marks out of order or across each other, and letters marked and erased", () => {
  const shapes = {
    "a deletion before a mark": tx => tx.ops.some((op, i) => isDeletion(op) && tx.ops.slice(i).some(isEdge)),
    "a deletion after every row": tx => marksIn(tx).length && isDeletion(tx.ops.at(-1)),
    "marks that are not in the order of the text": (tx, h) => placed(h, tx).some(({ from }, i, list) => i && from < list[i - 1].from),
    "marks that cross": (tx, h) => crossing(placed(h, tx)),
    "a mark on a letter that the group typed and erased": tx => marksIn(tx).length && erasedIn(tx).size,
    "two marks of one name": tx => new Set(marksIn(tx).map(op => op.name)).size < marksIn(tx).length,
  }
  for (const [name, has] of Object.entries(shapes)) {
    const loads = new Set()
    for (const v of scheduled) for (const at of [5, 6, 7, 8]) {
      const { history } = plan(v).steps[at].find(step => step.name === "load")
      if (history.slice(v.base.length).some(tx => has(tx, history))) loads.add(at)
    }
    assert.equal(loads.size, 4, `${name}: ${[...loads]}`)
  }
})

// Files that each have one thing wrong about a group. All are sound on their own,
// so only the history can tell.
// What followed something that is left out follows what that did.
function leaveOut(rows, gone) {
  const up = elem => gone.has(elem) ? up(rows.find(({ id }) => id === elem).elem) : elem
  return rows.filter(({ id }) => !gone.has(id)).map(row => ({ ...row, elem: up(row.elem) }))
}
const erasedRows = history => new Set(history.flatMap(tx => [...erasedIn(tx)]))
// The marks that a later one of their change has the name of and lies around.
const coveredIn = (history, tx) => placed(history, tx).filter((a, i, list) => list.slice(i + 1).some(b => a.op.name === b.op.name && b.from < a.from && a.to < b.to)).map(({ op }) => op)
const likeFirst = (rows, history, fix) => rows.map(row => isEdge(row) ? { ...row, ...fix(row, marksIn(changeOf(history, row.id))[0]) } : row)
const rowFaults = {
  "only the first mark of each change is kept": [(rows, h) => leaveOut(rows, new Set(h.flatMap(tx => marksIn(tx).slice(1)).flatMap(pairOf))), /operation count/,
    { crossed: files, quiet: ["fresh"] }],
  "marks that their own change covers are left out": [(rows, h) => leaveOut(rows, new Set(h.flatMap(tx => coveredIn(h, tx)).flatMap(pairOf))), /operation count/, { crossed: ["last", "fresh"], quiet: undefined }],
  "letters that their own change erased are left out": [(rows, h) => leaveOut(rows, erasedRows(h)), /operation count/, { crossed: files.slice(2), quiet: files.slice(2) }],
  "edges follow no letter that their own change erased": [(rows, h) => {
    const moved = new Map(leaveOut(rows, erasedRows(h)).map(row => [row.id, row]))
    return rows.map(row => isEdge(row) ? moved.get(row.id) : row)
  }, /wrong element/, { crossed: files.slice(2), quiet: ["last", "fresh"] }],
  "a change's deletions are forgotten if it also marks": [(rows, h) => rows.map(row => ({ ...row, links: row.links.filter(id => !marksIn(changeOf(h, id)).length) })), /successor count/, { crossed: files.slice(1), quiet: files.slice(2) }],
  "edges of one change at one place are in the order that it made them": [(rows, h) => {
    const runs = rows.reduce((all, row, i) => {
      if (i && isEdge(row) && isEdge(rows[i - 1]) && changeOf(h, row.id) === changeOf(h, rows[i - 1].id)) all.at(-1).push(row)
      else all.push([row])
      return all
    }, [])
    return runs.flatMap(run => run.sort(order))
  }, /expected mark(Begin|End)/, { crossed: ["next", "last", "fresh"], quiet: ["fresh"] }],
  "the marks of one change are closed from the inside out": [(rows, h) => {
    const open = new Map()
    return rows.map(row => {
      if (!isEdge(row)) return row
      const tx = changeOf(h, row.id), list = open.get(tx) ?? []
      open.set(tx, list)
      if (row.action === "markBegin") list.push(row)
      return row.action === "markBegin" ? row : { ...row, id: pairOf(list.pop())[1] }
    })
  }, /expected markEnd/, { crossed: files, quiet: ["fresh"] }],
  "the marks of one change share a name": [(rows, h) => likeFirst(rows, h, (row, { name }) => row.name && { name }), /wrong mark name/, { crossed: files, quiet: undefined }],
  "the marks of one change share a value": [(rows, h) => likeFirst(rows, h, (row, { value }) => row.name && { value }), /wrong (operation|value)/, { crossed: files, quiet: ["fresh"] }],
  "the marks of one change expand alike": [(rows, h) => likeFirst(rows, h, (row, op) =>
    ({ expand: row.name ? op.expand : changeOf(h, op.id).ops.find(({ id }) => id === pairOf(op)[1]).expand })), /wrong expansion/, { crossed: files, quiet: ["fresh"] }],
}
async function refused(v, key, wrong, reason) {
  const i = files.indexOf(key), at = savedBy[i], route = await run(v, writerFor(at), { inject: on(at, "save 1", () => wrong) })
  failedAt(route, "candidate", `${labels[at]}:${key}:witness`)
  if (reason) assert.match(route.result.error, reason)
  // It is kept as evidence after those before it.
  assert.deepEqual(Object.entries(route.result.saves), files.slice(0, i + 1).map((file, j) => [file, j === i ? wrong : route.saved[j]]))
}
for (const [name, [fault, reason, where]] of Object.entries(rowFaults)) test(`reject every save in which ${name}`, async () => {
  const caught = {}
  for (const v of all) for (const key of files) {
    const history = plan(v).cuts[key], wrong = document(history, { rows: rows => fault(rows, history) })
    if (wrong === document(history)) continue
    assert.deepEqual([...inspectFile(Buffer.from(wrong, "hex")).broken], [])
    await refused(v, key, wrong, reason)
    caught[v.id] = [...caught[v.id] ?? [], key]
  }
  const { crossed, quiet, ...others } = caught
  assert.ok(Object.keys(others).length)
  assert.deepEqual({ crossed, quiet }, where)
})
test("reject a save in which a change ends with its last row, as the file suggests", async () => {
  const last = tx => Math.max(tx.start - 1, ...tx.ops.filter(op => !isDeletion(op)).map(op => counter(op.id)))
  for (const v of own) for (const key of files.slice(1)) await refused(v, key, document(plan(v).cuts[key], { last }), /wrong maximum/)
})

// The same changes as a reader might put them together again from a file. Only
// the hashes tell, if the text and its marks do not.
const whole = (tx, ops = tx.ops) => [{ ops, start: tx.start }]
// A group as its letters, deletions and whole marks.
const units = ({ ops }) => ops.flatMap((op, i) => op.action === "markEnd" ? [] : [op.action === "markBegin" ? [op, ops[i + 1]] : [op]])
const readFaults = {
  "begins with its first row": [tx => {
    const first = Math.max(0, tx.ops.findIndex(op => !isDeletion(op)))
    return [{ ops: tx.ops.slice(first), start: tx.start + first }]
  }, { crossed: ["merge:next:inspect", "next:joined:inspect"], quiet: undefined }],
  "ends with its last row": [tx => whole(tx, tx.ops.slice(0, tx.ops.findLastIndex(op => !isDeletion(op)) + 1)), { crossed: ["late:right:inspect", "next:joined:inspect"], quiet: ["late:right:inspect", "next:joined:inspect"] }],
  "has its deletions after its rows": [tx => whole(tx, [...tx.ops.filter(op => !isDeletion(op)), ...tx.ops.filter(isDeletion)]), { crossed: ["merge:next:inspect", "next:joined:inspect"], quiet: ["return:fresh:inspect", "fresh:last:inspect"] }],
  "has its marks in the order of the text": [(tx, h) => {
    const from = new Map(placed(h, tx).map(({ op, from }) => [op, from]))
    const sorted = units(tx).filter(([op]) => from.has(op)).sort(([a], [b]) => from.get(a) - from.get(b))
    return whole(tx, units(tx).flatMap(unit => from.has(unit[0]) ? sorted.shift() : unit))
  }, { crossed: ["merge:next:inspect", "fresh:last:inspect"], quiet: ["return:fresh:inspect"] }],
  "has its marks after its text": [tx => whole(tx, units(tx).sort((a, b) => a.length - b.length).flat()), { crossed: ["late:right:inspect", "next:joined:inspect"], quiet: ["merge:next:inspect", "next:joined:inspect"] }],
  "has lost the marks that it covers": [(tx, h) => {
    const gone = new Set(coveredIn(h, tx).flatMap(pairOf))
    return whole(tx, tx.ops.filter(({ id }) => !gone.has(id)))
  }, { crossed: ["return:fresh:inspect", "fresh:last:inspect"], quiet: undefined }],
  "has lost the letters that it erased": [tx => {
    const gone = erasedIn(tx)
    return whole(tx, tx.ops.filter(op => !gone.has(isDeletion(op) ? op.elem : op.id)))
  }, { crossed: ["merge:next:inspect", "next:joined:inspect"], quiet: ["merge:next:inspect", "next:joined:inspect"] }],
  "is one change for each mark": [tx => {
    const parts = units(tx).reduce((all, unit) => (unit.length > 1 && all.at(-1).length ? all.push([...unit]) : all.at(-1).push(...unit), all), [[]])
    let { start } = tx
    return parts.map(ops => ({ ops, start: (start += ops.length) - ops.length }))
  }, { crossed: ["late:right:inspect", "left:base:inspect"], quiet: ["return:fresh:inspect", "fresh:last:inspect"] }],
}

// Run a candidate with one wrong rule. It fails at its first wrong reply, and if
// it has none then the route passes. Return where it failed, by vector.
async function exposed(faults, vectors = all) {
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
  const { crossed, quiet, ...others } = caught
  assert.ok(Object.keys(others).length, "no scheduled vector tells")
  return { crossed, quiet }
}
for (const [name, [fault, where]] of Object.entries(readFaults)) test(`reject a file, or what was read from one, if a change ${name}`, async () => {
  const read = h => remake(h, tx => fault(tx, h))
  // A product that saves every file right can still be wrong about what it loads.
  assert.deepEqual(await exposed({ read }), where)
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
test("a group put together wrong can look just the same as the right one", () => {
  for (const [v, key, name] of [[crossed, "joined", "begins with its first row"], [crossed, "joined", "has its deletions after its rows"], [crossed, "joined", "has its marks after its text"],
    [crossed, "last", "has lost the marks that it covers"], [crossed, "next", "has lost the letters that it erased"], [crossed, "last", "is one change for each mark"]]) {
    const history = plan(v).cuts[key], wrong = remake(history, tx => readFaults[name][0](tx, history))
    assert.ok(!same(wrong, history))
    assert.ok(looksLike(wrong, history), name)
  }
})

// Writers that give a group another shape. Both the edit and a file of such
// edits must fail, and the path tells a wrong number of changes from a wrong one.
const reshaped = rule => (history, actor, group) => {
  const honest = write(history, actor, group), [tx] = honest.slice(history.length)
  return tx ? remake(honest, change => change === tx ? rule(tx, honest) : whole(change)) : history
}
for (const [name, writes, where] of [
  ["each edit is a change", (history, actor, group) => group.reduce((h, edit) => write(h, actor, [edit]), history), { crossed: ["late:late:delta", "left:left0:delta"], quiet: ["merge:last:delta", "left:left1:delta"] }],
  ["its deletions come last", reshaped(readFaults["has its deletions after its rows"][0]), { crossed: ["merge:last:delta", "left:left0:delta"], quiet: ["merge:last:delta"] }],
  ["its marks come last", reshaped(readFaults["has its marks after its text"][0]), { crossed: ["late:late:delta", "left:left0:delta"], quiet: ["merge:last:delta", "left:left1:delta"] }],
  ["a mark covered by a later one is dropped", reshaped(readFaults["has lost the marks that it covers"][0]), { crossed: ["merge:last:delta"], quiet: undefined }],
  ["a group without effect is a change", (history, actor, group) => {
    const honest = write(history, actor, group)
    return same(honest, history) ? append(history, actor, []) : honest
  }, { crossed: undefined, quiet: ["late:late:delta", "left:left0:delta"] }],
]) test(`reject a writer, and a save of what it wrote, if ${name}`, async () => {
  assert.deepEqual(await exposed({ author: p => writes(p.before, p.actor, p.group) }), where)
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

// A resumed group meets edges and letters that came from the file or arrived
// after it, and then those of its own. Each edit must see them all.
const within = history => {
  const ids = new Set(history.flatMap(tx => tx.ops.map(({ id }) => id)))
  return ({ id }) => ids.has(id)
}
for (const [name, stale, where] of [
  ["only its first edit sees the edges from the file", p => i => i ? { unseen: within(p.filed) } : undefined, { crossed: ["late:late:delta", "next:next:delta"], quiet: ["fresh:fresh:delta"] }],
  ["only its first edit sees the edges that arrived after the file", p => i => i ? { unseen: within(p.received) } : undefined, { crossed: ["merge:last:delta"], quiet: undefined }],
  ["it does not see its own edges beside those from the file", p => () => p.filed.length ? { unseen: slot => !within(p.before)(slot) } : undefined, { crossed: ["merge:last:delta", "right:right0:delta"], quiet: ["merge:last:delta"] }],
  ["it follows letters of the file that it has just erased", p => () => ({ erased: slot => shownIn(p.before).some(({ id }) => id === slot.id) && within(p.filed)(slot) }), { crossed: ["merge:last:delta", "left:left0:delta"], quiet: undefined }],
]) test(`reject a resumed group if ${name}`, async () => {
  assert.deepEqual(await exposed({ author: p => make(p.before, p.actor, p.group, stale(p)) }), where)
})

// An actor and its counts have to come from the file, as nothing else says where
// it stopped. The last operation can be the end of a mark, or have no row at all.
const resumed = { 3: "late", 5: "next", 6: "last", 7: "fresh" }, authors = Object.values(resumed)
const mine = ({ before, actor }) => before.filter(tx => tx.actor === actor)
const stored = history => Math.max(...rowsOf(history).map(({ id }) => counter(id)))
for (const [name, change, where] of [
  ["it takes a new actor", () => ({ actor: "ff", seq: 1 }), { crossed: authors, quiet: ["last", "fresh"] }],
  ["its sequence repeats its last", ({ tx }) => ({ seq: tx.seq - 1 }), { crossed: authors, quiet: ["last", "fresh"] }],
  ["it counts from the last row", ({ before }) => ({ start: stored(before) + 1 }), { crossed: ["late", "next"], quiet: ["last"] }],
  ["it counts from the last begin of a mark", ({ before }) => ({ start: Math.max(...before.flatMap(marksIn).map(({ id }) => counter(id))) + 1 }), { crossed: authors, quiet: ["last", "fresh"] }],
  ["it counts from the first operation of its last change", p => ({ start: mine(p).at(-1).start + 1 }), { crossed: authors, quiet: ["last", "fresh"] }],
  ["it counts from its own last operation", p => ({ start: end(mine(p).at(-1)) + 1 }), { crossed: ["last", "fresh"], quiet: ["last", "fresh"] }],
  ["it has lost one of two heads", ({ tx }) => ({ deps: tx.deps.slice(-1) }), { crossed: ["next", "last"], quiet: ["last"] }],
]) test(`reject a resumed author if ${name}`, async () => {
  const caught = { crossed: [], quiet: [] }
  for (const v of own) for (const [at, key] of Object.entries(resumed)) {
    const author = p => {
      const [tx] = p.history.slice(p.before.length)
      if (p.at !== +at || !tx) return
      const ids = new Map(tx.ops.map(({ id }, i) => [id, i])), rows = tx.ops.map(op => ({ ...op, elem: ids.get(op.elem) ?? op.elem }))
      return append(p.before, p.actor, rows, change({ ...p, tx }))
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

// Exports and files stay right, so only the two formatting reports can expose
// readers that take a group from a file otherwise than its author meant.
const groupOf = ({ history }, { id }) => changeOf(history, id)
const isFirst = (p, mark) => marksIn(groupOf(p, mark))[0].id === mark.id
for (const [name, covers, later, where] of [
  ["only the first mark of a change in a file", p => mark => isFirst(p, mark) || !p.filed.includes(groupOf(p, mark)), , { crossed: ["late:right:inspect", "left:base:inspect"], quiet: ["return:fresh:inspect"] }],
  ["only the first mark of a group that arrives after the file", p => mark => isFirst(p, mark) || !p.received.includes(groupOf(p, mark)), , { crossed: undefined, quiet: undefined }],
  ["no mark over the text of its own change, once in a file", p => (mark, letter) => !p.filed.includes(groupOf(p, mark)) || groupOf(p, mark) !== groupOf(p, letter), , { crossed: ["late:right:inspect", "next:joined:inspect"], quiet: undefined }],
  ["the first of two marks that a change in a file gives one name", () => undefined, p => (a, b) =>
    p.filed.includes(groupOf(p, a)) && groupOf(p, a) === groupOf(p, b) ? order(b, a) : order(a, b), { crossed: ["merge:next:inspect", "fresh:last:inspect"], quiet: ["return:fresh:inspect"] }],
  ["the later of two marks from a file by its place in the text", () => undefined, p => {
    const at = new Map(slotsOf(p.history).map(({ id }, i) => [id, i])), filed = within(p.filed)
    return (a, b) => filed(a) && filed(b) ? at.get(a.id) - at.get(b.id) : order(a, b)
  }, { crossed: ["merge:next:inspect", "fresh:last:inspect"], quiet: ["return:fresh:inspect"] }],
]) for (const field of ["marks", "spans"]) test(`reject ${field} that show ${name}`, async () => {
  assert.deepEqual(await exposed({ show: p => ({ ...seen(p.history), [field]: look(p.history, covers(p), later?.(p))[field] }) }), where)
})
// An end names no mark. Its ID alone pairs it, however the marks of a group lie.
function nested(history) {
  const open = new Map(), ends = new Map()
  for (const slot of slotsOf(history).filter(isEdge)) {
    const tx = changeOf(history, slot.id), list = open.get(tx) ?? []
    open.set(tx, list)
    slot.action === "markBegin" ? list.push(slot.id) : ends.set(list.pop(), slot.id)
  }
  return ({ id }) => ends.get(id)
}
test("reject a reader that closes the marks of a change from the inside out", async () => {
  const show = ({ history }) => look(history, undefined, undefined, nested(history))
  // In the last group of quiet an unmark outranks the mark that it crosses.
  assert.deepEqual(await exposed({ show }), { crossed: ["prepare:base:inspect", "left:base:inspect"], quiet: undefined })
})

test("a group exported in parts, or without one of its edges, is never passed on and is blamed on its own role", async () => {
  // A change that stops early, and the rest as another.
  function parts(tx, i) {
    const first = transaction({ ...tx, ops: tx.ops.slice(0, i) })
    return [first, transaction({ ...tx, seq: tx.seq + 1, start: tx.start + i, deps: [first.hash], ops: tx.ops.slice(i) })].map(part => part.bytes)
  }
  let faults = 0
  for (const v of own) for (const { at, name, call, stage, before, history } of plan(v).asked) {
    if (!["changes", "delta"].includes(name) || name === "delta" && before === history) continue
    const tx = history.at(-1), cut = tx.ops.length - 1
    for (const damage of [list => list.slice(0, -1), list => [...list.slice(0, -1), ...parts(tx, cut)], list => list.with(-1, parts(tx, cut)[0]),
      list => list.with(-1, list.at(-1).slice(0, 8) + "00000000" + list.at(-1).slice(16))]) for (const writer of writers) {
      let wrong
      const route = await run(v, writer, { inject: on(at, call, p => wrong = damage(p.reply)) })
      failedAt(route, roleAt(at, writer), stage)
      assert.equal(route.processes[at].calls.at(-1)[1], wrong)
      faults++
    }
  }
  assert.equal(faults, (17 + 6 + 18 + 4) * 8)
})

test("a stale file, a refused request or a reply for each edit ends the route there", async () => {
  for (const v of own) for (const [i, key] of files.entries()) for (const stale of files.slice(0, i)) {
    const { cuts } = plan(v), old = document(cuts[stale])
    if (!same(cuts[stale], cuts[key])) await refused(v, key, old)
    else passed(await run(v, writerFor(savedBy[i]), { inject: on(savedBy[i], "save 1", () => old) }))
  }
  for (const v of own) for (const { at, name, call, stage, fields } of plan(v).asked) {
    for (const [properties, status] of [[{ status: "failed" }, "failed"], [{}, "infrastructure-error"]]) {
      failedAt(await run(v, writerFor(at), { inject: on(at, call, () => { throw Object.assign(Error("request rejected"), properties) }) }), "candidate", stage, status)
    }
    if (name === "edit") failedAt(await run(v, writerFor(at), { inject: on(at, call, () => fields.do.map(() => null)) }), "candidate", stage)
  }
})

// Malformed files stay here: no product is ever given one.
test("no byte of a file with groups can change unnoticed, nor can any be missing or left over", async () => {
  const hex = document(plan(crossed).cuts.next), body = expand(hex), refuse = async wrong => {
    const route = await run(crossed, "rust", { inject: on(5, "save 1", () => wrong) })
    failedAt(route, "candidate", "next:next:witness")
    assert.equal(route.processes.length, 6)
  }
  for (const i of body.keys()) for (const bit of [1, 0x80]) await refuse(frame(0, Buffer.from(body.with(i, body[i] ^ bit))))
  for (const wrong of ["", hex.slice(0, -2), hex + "00", hex + hex, hex.slice(0, 8) + "00000000" + hex.slice(16), frame(0, body.subarray(0, -2)), frame(0, cat(body, [0])), frame(1, body),
    plan(crossed).cuts.next.at(-1).bytes]) await refuse(wrong)
  // Old documents lack the index of the heads, here the last byte alone.
  passed(await run(crossed, writerFor(0), { inject: on(0, "save 1", () => frame(0, expand(document(crossed.base)).subarray(0, -1))) }))
})

const ranges = role => ({ inject: p => p.role === role && p.name === "inspect" ? { ...p.reply, marks: Object.fromEntries(Object.entries(p.reply.marks).map(([path, list]) =>
  [path, list.flatMap(m => Array.from({ length: m.end - m.start }, (_, i) => ({ ...m, start: m.start + i, end: m.start + i + 1 })))])) } : undefined })
test("only a general peer may split ranges", async () => {
  for (const writer of writers) {
    passed(await run(crossed, writer, ranges("rust")))
    passed(await run(crossed, writer, { profile: "core", ...ranges("candidate") }))
    const route = await run(crossed, writer, ranges("candidate"))
    failedAt(route, "candidate", writer === "candidate" ? "prepare:base:inspect" : "left:base:inspect")
    assert.match(route.result.error, /\$\/marks/)
  }
})

const partial = all => all.map(c => all.filter(x => x !== c))
// Groups through changes and saves of single marks, offered together, say nothing
// about files of groups. Nor do groups of plain splices in files.
const ineligible = [[], ...partial(narrow), ...partial(core), narrow.with(5, "root-text-mark-group-documents@2"), ["root-text-mark-group-documents@1"],
  ["read", "splices", "writes", "groups", "documents", "saves"].map(c => `root-text-mark-${c}@1`),
  ["splices", "groups", "documents", "group-documents"].map(c => `root-text-${c}@1`), [...core.slice(0, -1), ...narrow.slice(0, 5)]]
test("each of the nine processes must offer the profile that was scheduled", async () => {
  const offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const [at, label] of labels.entries()) for (const writer of writers) {
    const role = roleAt(at, writer), refused = role === "rust" ? [narrow, ...ineligible] : [core, ...ineligible]
    for (const caps of refused) failedAt(await run(crossed, writer, offer(role, caps, at)), role, label + ":hello")
  }
  failedAt(await run(crossed, "candidate", { profile: "core", ...offer("candidate", narrow) }), "candidate", "prepare:hello")
  // The complete general set takes precedence, and less than that takes nothing away.
  for (const caps of partial(core)) passed(await run(crossed, "candidate", offer("candidate", [...caps, ...narrow])))
  for (const caps of [narrow, ...partial(narrow)]) passed(await run(crossed, "candidate", { profile: "core", ...offer("candidate", [...core, ...caps]) }))
})

const hello = (capabilities, version = "1") => JSON.stringify({ ok: { protocol: 2, version, capabilities } })
const answering = (...args) => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(...args))})); process.stdin.resume()`] })
test("an incomplete profile is unsupported and passes nothing", async () => {
  for (const capabilities of ineligible) {
    const report = await markGroupDocuments("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["mark-group-documents", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await markGroupDocuments("control", answering(narrow, "2"), 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
})

test("the command never passes groups and files apart, and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "mark-group-documents-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 5)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "mark-group-documents", ...args], { encoding: "utf8", maxBuffer: 2 ** 26, cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "mark-group-documents", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, clone(markGroupDocumentVectors(7)))
    assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex"))
    for (const args of [[], ["crossed", ...common], [...common, "--count", "2"], [...common, "--seed", "-1"]]) {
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
// marked as broken, exits unsuccessfully. That one can give another raw answer.
const replay = `
  const [hello, scripts, broken, index, raw] = JSON.parse(process.argv[1])
  let live = scripts.map((steps, i) => ({ steps, i })), at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return console.log(hello)
    live = live.filter(({ steps }) => at <= steps.length && JSON.stringify(steps[at - 1][0]) === line)
    if (!live.length) process.exit(3)
    if (live[0].i === broken && at === index) return console.log(raw)
    console.log(JSON.stringify({ ok: live[0].steps[at - 1][1] }))
  }).on("close", () => { process.exitCode = !live.some(({ steps }) => steps.length === at) ? 4 : live[0].i === broken ? 1 : 0 })`
test("every process is fresh and must exit cleanly, and a malformed file fails where it is given", async () => {
  for (const writer of writers) {
    const recorded = await run(crossed, writer, { carrier: distinct, pack: tagged })
    passed(recorded)
    const live = (...fault) => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[fault[0]]), ...fault.slice(1)])] }
      }
      return run(crossed, writer, { peers: { candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "mark-group-documents" } })
    }
    assert.deepEqual((await live()).result, recorded.result)
    // The late author and the last process save nothing that could tell.
    for (const at of [3, 8]) {
      const { result: r } = await live(at)
      assert.deepEqual([r.status, r.stage], ["failed", `${roleAt(at, writer)}:${labels[at]}:exit`])
    }
    const at = writer === "rust" ? 5 : 4, key = files[savedBy.indexOf(at)], { calls } = recorded.processes[at], index = calls.findIndex(([{ op }]) => op === "save"), file = calls[index][1]
    for (const [raw, reason] of [[null, /invalid reply/], [[file], /invalid reply/], [file.slice(1), /invalid reply/], [file.toUpperCase(), /invalid reply/], ["zz", /invalid reply/]]) {
      const { result: r } = await live(at, index + 1, JSON.stringify({ ok: raw }))
      assert.deepEqual([r.status, r.stage], ["failed", `candidate:${labels[at]}:${key}:save`])
      assert.match(r.error, reason)
      assert.ok(!Object.hasOwn(r.saves, key))
    }
  }
})
