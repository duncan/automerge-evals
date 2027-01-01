import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { inspectFile } from "../runner/format.js"
import { markDocumentRoute, markDocuments, markDocumentVectors } from "../runner/mark-documents.js"
import { markCut, markEdit } from "../runner/mark-model.js"
import { markVectors } from "../runner/mark-vectors.js"

const heads = history => history.filter(tx => !history.some(({ deps }) => deps.includes(tx.hash))).map(tx => tx.hash).sort()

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
const sum = (type, data) => createHash("sha256").update(cat([type], sized(data))).digest().subarray(0, 4)
const frame = (type, data, checksum = sum(type, data)) => cat(Buffer.from("856f4a83", "hex"), checksum, [type], sized(data)).toString("hex")
const typeOf = hex => parseInt(hex.slice(16, 18), 16)
function payload(hex) {
  const all = Buffer.from(hex, "hex")
  let at = 9, n = 0, scale = 1
  for (; all[at] > 127; at++, scale *= 128) n += (all[at] - 128) * scale
  n += all[at++] * scale
  assert.equal(all.length, at + n)
  return all.subarray(at)
}
function canonical(hex) {
  const body = typeOf(hex) === 2 ? inflateRawSync(payload(hex)) : payload(hex)
  assert.equal(hex.slice(8, 16), sum(1, body).toString("hex"))
  return frame(1, body)
}

// How a product exports one change. Empty stored blocks before the rest add five
// bytes each and change nothing, so no two processes need write the same bytes.
const padded = (data, n) => cat(...Array(n).fill([0, 0, 0, 255, 255]), deflateRawSync(data))
const never = hex => hex
const always = hex => frame(2, deflateRawSync(payload(hex)), sum(1, payload(hex)))
const threshold = hex => hex.length > 512 ? always(hex) : hex
const pad = n => hex => frame(2, padded(payload(hex), n), sum(1, payload(hex)))
const distinct = (hex, at) => pad(at + 1)(hex)

// How it stores one column of a file: compressed, or plain if this is undefined.
const plain = () => undefined
const large = (table, spec, data) => data.length >= 256 ? deflateRawSync(data) : undefined
const marked = (table, spec, data, at) => table === "changes" && spec === 1 ? padded(data, at + 1) : large(table, spec, data)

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
// A column of nothing but nulls is left out, as is any other empty one.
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

// A synthetic save. Walk the tree of insertions, rather than the model's list of
// slots, so that deleted characters keep their rows. A deletion appears only as a
// successor. This is not adapter evidence by itself, but see the digests below.
// Faults change the rows, the changes, the heads, the actors or the stored columns.
const codes = { insert: 1, markBegin: 7, markEnd: 7 }
const tagOf = value => value?.str !== undefined ? 6 : value?.bool === undefined ? 0 : value.bool ? 2 : 1
function document(history, { at = 0, pack = large, rows: editRows = x => x, changes: editChanges = x => x,
  heads: editHeads = x => x, actors: editActors = x => x, index: editIndex = x => x, tail = [], seal = frame } = {}) {
  const actors = editActors([...new Set(history.map(tx => tx.actor))].sort())
  const ref = id => [actors.indexOf(id.split("@")[1]), Number(id.split("@")[0])]
  const ascending = (x, y) => {
    const [a, b] = [ref(x), ref(y)]
    return a[1] - b[1] || a[0] - b[0]
  }
  const ops = history.flatMap(tx => tx.ops)
  const subtree = elem => ops.filter(o => codes[o.action] !== undefined && o.elem === elem).sort((a, b) => ascending(b.id, a.id))
    .flatMap(o => [o, ...subtree(o.id)])
  const walked = [...ops.filter(o => o.action === "makeText"), ...subtree("_head")].map(o => ({
    ...o, insert: o.action !== "makeText", code: codes[o.action] ?? 4, tag: tagOf(o.value), text: o.value?.str ?? "",
    links: ops.filter(d => d.pred.includes(o.id)).map(d => d.id).sort(ascending),
  }))
  const rows = editRows(walked, ascending), links = rows.flatMap(o => o.links.map(ref)), values = rows.map(o => Buffer.from(o.text))
  const object = rows.map(o => o.object === "_root" ? [null, null] : ref(o.object))
  const element = rows.map(o => !o.elem ? [null, null] : o.elem === "_head" ? [null, 0] : ref(o.elem))

  const position = hash => history.findIndex(tx => tx.hash === hash)
  const changes = editChanges(history.map(tx => ({
    actor: actors.indexOf(tx.actor), seq: tx.seq, maxOp: tx.start + tx.ops.length - 1, time: 0, deps: tx.deps.map(position),
  })))
  const tips = editHeads(heads(history))
  const tables = {
    changes: [
      [0x01, ulebs(changes.map(c => c.actor))], [0x03, deltas(changes.map(c => c.seq))], [0x13, deltas(changes.map(c => c.maxOp))],
      [0x23, deltas(changes.map(c => c.time))], [0x40, ulebs(changes.map(c => c.deps.length))],
      [0x43, deltas(changes.flatMap(c => c.deps))], [0x56, ulebs(changes.map(() => 7))],
    ],
    operations: [
      [0x01, some(object.map(o => o[0]), ulebs)], [0x02, some(object.map(o => o[1]), ulebs)],
      [0x11, some(element.map(e => e[0]), ulebs)], [0x13, some(element.map(e => e[1]), deltas)],
      [0x15, rle(rows.map(o => o.key ?? null), key => sized(Buffer.from(key)))],
      [0x21, ulebs(rows.map(o => ref(o.id)[0]))], [0x23, deltas(rows.map(o => ref(o.id)[1]))],
      [0x34, flags(rows.map(o => o.insert))], [0x42, ulebs(rows.map(o => o.code))],
      [0x56, ulebs(rows.map((o, i) => values[i].length * 16 + o.tag))], [0x57, cat(...values)],
      [0x80, ulebs(rows.map(o => o.links.length))], [0x81, ulebs(links.map(l => l[0]))], [0x83, deltas(links.map(l => l[1]))],
      [0x94, rows.some(o => o.expand) ? flags(rows.map(o => !!o.expand)) : []], [0xa5, some(rows.map(o => o.name ?? null), names => rle(names, name => sized(Buffer.from(name))))],
    ],
  }
  const directory = Object.entries(tables).map(([table, columns]) => columns.filter(([, data]) => data.length).map(([spec, data]) => {
    const packed = pack(table, spec, data, at)
    return packed ? [spec | 8, packed] : [spec, data]
  }))
  return seal(0, cat(leb(actors.length), ...actors.map(a => sized(Buffer.from(a, "hex"))), leb(tips.length), ...tips.map(h => Buffer.from(h, "hex")),
    ...directory.flatMap(columns => [leb(columns.length), ...columns.flatMap(([spec, data]) => [leb(spec), leb(data.length)])]),
    ...directory.flat().map(([, data]) => data), ...editIndex(tips.map(position)).map(leb), tail))
}

const scheduled = markDocumentVectors(42), shared = markVectors(42).length
// Letters and their mark are in the file, but all deleted. R then arrives from
// someone who still saw them, after the deleted a and so inside the mark. No
// other display here depends on a mark that covered nothing when it was loaded.
const erased = (() => {
  const s = (at, count, insert) => ["splice", ["t"], at, count, insert]
  const seen = [["put", ["t"], { text: "ab" }], ["mark", ["t"], 0, 2, "b", { bool: true }, "none"]].reduce((h, edit) => markEdit(h, "aa", edit), [])
  return { id: "late-into-erased", history: [...markEdit(seen, "bb", s(0, 2, "")), markEdit(seen, "bc", s(1, 0, "R")).at(-1)] }
})()
const every = scheduled
const find = id => scheduled.find(v => v.id === id)
const core = ["core@1", "text@1", "marks@1", "spans@1", "changes@1", "conflicts@1", "binary@1"]
const narrow = ["root-text-mark-read@1", "root-text-mark-documents@1"]
const offered = { core, "mark-documents": narrow }
const writers = ["rust", "javascript"], cuts = ["early", "full"], profiles = ["core", "mark-documents"]
const clone = value => JSON.parse(JSON.stringify(value))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const bytes = tx => tx.bytes

// The history in the file and the history one change later.
const plans = new Map()
function plan(v, cut) {
  const name = `${v.id} ${cut}`
  if (!plans.has(name)) {
    const { history } = v, [{ key }] = history[0].ops, [{ text }] = Object.values(read(history).state)
    plans.set(name, cut === "early" ? [history.slice(0, -1), history] : [history, markEdit(history, "dd", ["splice", [key], [...text].length, 0, "X"])])
  }
  return plans.get(name)
}

// A reader written apart from the model. Visit the tree of insertions by
// descending ID. A mark covers the letters between its two ends, and per name
// the greatest ID counts. Each fault breaks one rule for what came from a file,
// which holds the first changes of the history.
function read(history, fault = "", filed = history) {
  const ops = history.flatMap(tx => tx.ops), [text] = ops, loaded = new Set(filed.flatMap(tx => tx.ops).map(op => op.id))
  const gone = new Set(ops.flatMap(op => op.pred)), goneInFile = new Set(filed.flatMap(tx => tx.ops).flatMap(op => op.pred))
  const nodes = new Map(ops.filter(op => op.action in codes).map(op => [op.id, op]))
  const split = id => [Number(id.split("@")[0]), id.split("@")[1]]
  const order = (a, b) => {
    const [[x, i], [y, j]] = [split(a.id), split(b.id)], late = op => fault === "later rows come first" && !loaded.has(op.id)
    return late(a) - late(b) || x - y || (i < j ? -1 : i > j ? 1 : 0)
  }
  const skips = (op, elem) => loaded.has(elem) && (fault === "rows follow what is visible" && goneInFile.has(elem) ||
    !loaded.has(op.id) && (fault === "later text follows what is visible" && goneInFile.has(elem) ||
      fault === "later text cannot follow a boundary" && codes[nodes.get(elem).action] === 7))
  const parent = op => {
    let { elem } = op
    while (elem !== "_head" && skips(op, elem)) elem = nodes.get(elem).elem
    return elem
  }
  const children = Map.groupBy(nodes.values(), parent), slots = [], open = []
  const visit = id => open.push(...(children.get(id) ?? []).sort(order))
  for (visit("_head"); open.length; visit(slots.at(-1).id)) slots.push(open.pop())

  const at = new Map(slots.map(({ id }, i) => [id, i])), shows = slots.map(op => op.action === "insert" && !gone.has(op.id))
  let marks = slots.filter(op => op.action === "markBegin").map(op => {
    const [counter, actor] = split(op.id), end = nodes.get(`${counter + 1}@${actor}`)
    return { ...op, end, from: at.get(op.id), to: at.get(end.id) }
  })
  if (fault === "an end closes the nearest mark") {
    const begun = []
    for (const [i, { action }] of slots.entries()) {
      if (action === "markBegin") begun.push(marks.find(({ from }) => from === i))
      if (action === "markEnd" && begun.length) begun.pop().to = i
    }
  }
  if (fault === "names are normalized") marks = marks.map(mark => ({ ...mark, name: mark.name.normalize("NFC") }))
  if (fault === "false is read as true") marks = marks.map(mark => ({ ...mark, value: mark.value.bool === false ? { bool: true } : mark.value }))
  const nothing = ({ from, to }) => !slots.some((op, i) => from < i && i < to && op.action === "insert" && loaded.has(op.id) && !goneInFile.has(op.id))
  const drops = {
    "removals are left out": mark => mark.value.null === null, "empty strings are left out": mark => mark.value.str === "",
    "marks over nothing are left out": nothing,
    "marks at deleted letters are left out": mark => goneInFile.has(mark.elem) || goneInFile.has(mark.end.elem),
  }[fault] ?? (() => false)
  marks = marks.filter(mark => !loaded.has(mark.id) || !drops(mark))
  const rank = {
    "the last mark in the file wins": (a, b) => a.from - b.from,
    "marks in the file win": (a, b) => loaded.has(a.id) - loaded.has(b.id) || order(a, b),
  }[fault]
  marks.sort(rank ?? order)

  const ranges = [], runs = [], last = new Map()
  let n = 0, before
  for (const [i, op] of slots.entries()) {
    if (!shows[i]) continue
    const shown = new Map()
    for (const mark of marks) if (mark.from < i && i < mark.to &&
      !(fault === "later text takes no mark from the file" && loaded.has(mark.id) && !loaded.has(op.id))) shown.set(mark.name, mark.value)
    const now = [...shown].filter(([, value]) => value.null !== null).sort(([a], [b]) => a < b ? -1 : 1)
    for (const [name, value] of now) {
      const range = last.get(name)
      if (range?.end === n && same(range.value, value)) range.end++
      else {
        last.set(name, { name, start: n, end: n + 1, value })
        ranges.push(last.get(name))
      }
    }
    if (before && same(before, now)) runs.at(-1).text += op.value.str
    else runs.push({ text: op.value.str, ...(now.length && { marks: Object.fromEntries(now) }) })
    before = now
    n++
  }
  const pointer = "/" + text.key.replaceAll("~", "~0").replaceAll("/", "~1"), report = list => list.length ? { [pointer]: list } : {}
  return clone({
    state: { [text.key]: { text: slots.filter((_, i) => shows[i]).map(op => op.value.str).join("") } }, objects: { [pointer]: text.id },
    conflicts: {}, heads: heads(history), graph: Object.fromEntries(history.map(tx => [tx.hash, tx.deps])),
    actors: Object.fromEntries(history.map(tx => [tx.hash, tx.actor])), marks: report(ranges), spans: report(runs),
  })
}
// The order in which ranges are listed does not matter.
const shape = o => JSON.stringify({ ...o, marks: Object.entries(o.marks).map(([path, list]) => [path, list.map(x => JSON.stringify(x)).sort()]) })

// Two synthetic processes, never both at once. Each knows only the changes and
// the file that it was given. inject replaces a reply, and show what is read.
async function run(v, cut, writer, { profile = "mark-documents", carrier = never, pack = large, offers = () => {}, inject = () => {}, show = h => read(h), peers } = {}) {
  const processes = [], held = new Map(), known = new Map(plan(v, cut)[1].map(tx => [tx.bytes, tx]))
  let active = false
  async function session(role, visit) {
    assert.equal(active, false, "opened a process before the last one closed")
    active = true
    const process = { role, calls: [] }, counts = {}
    processes.push(process)
    let history, filed
    try {
      return await visit({ capabilities: offers(role) ?? (role === "candidate" ? offered[profile] : core), call: async request => {
        const { op, doc, data, since } = request
        let reply = null
        assert.equal(doc, op === "reset" ? undefined : "a")
        if (op === "create") history = []
        else if (op === "load") {
          assert.ok(held.has(data), "loaded a file that nobody saved")
          history = filed = held.get(data)
        } else if (op === "apply") {
          for (const hex of data) {
            const tx = known.get(canonical(hex))
            assert.ok(tx && !history.includes(tx), "delivered an unknown change, or one twice")
            assert.ok(tx.deps.every(dep => history.some(({ hash }) => hash === dep)), "delivered a change before its dependency")
            history = [...history, tx]
          }
        } else if (op === "inspect") reply = role === "candidate" ? show(history, filed) : read(history)
        else if (op === "changes") {
          const seen = new Set(since)
          for (const hash of seen) for (const dep of history.find(tx => tx.hash === hash).deps) seen.add(dep)
          reply = history.filter(tx => !seen.has(tx.hash)).map(tx => carrier(tx.bytes))
        } else if (op === "save") reply = document(history, { pack })
        else assert.equal(op, "reset")
        counts[op] = (counts[op] ?? 0) + 1
        reply = inject({ role, op, call: `${role} ${op} ${counts[op]}`, reply, history }) ?? reply
        if (op === "save") held.set(reply, history)
        process.calls.push([request, reply])
        return reply
      } })
    } finally {
      active = false
    }
  }
  const result = await markDocumentRoute(peers ?? { candidate: "candidate", rust: "rust", javascript: "javascript", profile }, v, cut, writer, peers ? undefined : session)
  return { result, processes }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.cut} ${r.writer} ${r.stage}: ${r.error}`)
function failedAt({ result: r, processes }, stage, status, reason = /./) {
  assert.deepEqual([r.status, r.stage], [status, stage], `${r.id} ${r.cut}: ${r.error}`)
  assert.match(r.error, reason)
  assert.ok(!Object.hasOwn(r, "heads"))
  // A writer at fault ends the route before the candidate starts.
  assert.equal(processes.length, stage.startsWith("candidate:") ? 2 : 1)
}
const on = (call, f) => p => p.call === call ? f(p) : undefined

test("a fresh candidate gets the file, then the one change that the writer exported", async () => {
  for (const v of every) for (const cut of cuts) for (const writer of writers) for (const profile of profiles) {
    const original = clone(v), route = await run(v, cut, writer, { profile, carrier: always }), { result: r, processes: [first, second] } = route
    passed(route)
    assert.deepEqual(clone(v), original)
    const [before, after] = plan(v, cut), file = document(before), [tx] = after.slice(before.length), delta = [always(tx.bytes)]
    assert.deepEqual(r, { id: v.id, cut, writer, file, delta, status: "passed", heads: heads(after) })
    assert.deepEqual([route.processes.length, first.role, second.role], [2, writer, "candidate"])
    const doc = "a", check = history => [{ op: "inspect", doc }, { op: "changes", doc, since: [] }, { op: "changes", doc, since: heads(history) }]
    const since = { op: "changes", doc, since: heads(before) }
    assert.deepEqual(first.calls.map(([request]) => request), [{ op: "reset" }, { op: "create", doc, actor: "dd" },
      { op: "apply", doc, data: before.map(bytes) }, ...check(before), { op: "save", doc }, { op: "apply", doc, data: [tx.bytes] }, ...check(after), since])
    assert.deepEqual(second.calls.map(([request]) => request), [{ op: "reset" }, { op: "load", doc, actor: "ffff", data: file },
      ...check(before), { op: "apply", doc, data: delta }, ...check(after), since])
  }
})

test("the added vectors reach marks over nothing and the sizes of columns", () => {
  assert.deepEqual(scheduled.slice(0, shared), markVectors(42))
  assert.deepEqual(find(erased.id), erased)
  const added = scheduled.slice(shared).map(v => v.id)
  assert.deepEqual(added, ["only-boundaries", "hidden-rows", "many-pairs", "name-248", "name-249", "value-254", "value-255",
    "dead-tail", "flags-late", "late-into-erased"])
  assert.equal(new Set(scheduled.map(v => v.id)).size, scheduled.length)
  const files = (id, cut) => plan(find(id), cut)[0], final = (id, cut) => read(plan(find(id), cut)[1])
  // Only names or values reach 256 bytes, from which the products compress.
  for (const [id, name, size] of [["name-248", "a5", 255], ["name-249", "a5", 256], ["value-254", "57", 255], ["value-255", "57", 256]]) {
    const sizes = {}
    document(files(id, "full"), { pack: (table, spec, data) => void (sizes[`${table} ${spec.toString(16)}`] = data.length) })
    assert.equal(sizes[`operations ${name}`], size)
    assert.ok(Object.entries(sizes).every(([column, n]) => column === `operations ${name}` || n < 100))
  }
  for (const [id, operations] of [["only-boundaries", 4], ["hidden-rows", 512], ["many-pairs", 128]]) {
    assert.equal(plan(find(id), "full")[1].flatMap(tx => tx.ops).length, operations)
  }
  for (const id of ["only-boundaries", "hidden-rows"]) {
    assert.deepEqual([final(id, "early").state, final(id, "early").marks], [{ t: { text: "" } }, {}])
    assert.deepEqual([final(id, "full").marks, final(id, "full").spans], [{}, { "/t": [{ text: "X" }] }])
  }
  const gone = plan(erased, "early").map(h => read(h))
  assert.deepEqual(gone.map(o => [o.state.t.text, o.marks, o.spans]),
    [["", {}, {}], ["R", { "/t": [{ name: "b", start: 0, end: 1, value: { bool: true } }] }, { "/t": [{ text: "R", marks: { b: { bool: true } } }] }]])
  const [{ text, marks }, rest] = final("many-pairs", "full").spans["/t"]
  assert.deepEqual([text, rest], ["a", { text: "bX" }])
  assert.deepEqual(marks, Object.fromEntries(Array.from({ length: 62 }, (_, i) => [`m${i}`, { bool: i % 2 === 0 }])))
})

test("any seed changes only its own vector, and both cuts of it pass", async () => {
  for (const seed of [0, 1, 7, 2 ** 31 - 1]) {
    const all = markDocumentVectors(seed), i = all.findIndex(v => v.id === `seeded-${seed}`)
    assert.deepEqual(all.toSpliced(i, 1), scheduled.toSpliced(i, 1))
    for (const cut of cuts) passed(await run(all[i], cut, "rust"))
  }
})

// What a candidate shows when it reads marks by one wrong rule. Files, exports
// and everything else stay right. Some faults show as soon as the file is open,
// and the others only when the next change arrives.
const faults = [
  ["an end closes the nearest mark", "load"], ["the last mark in the file wins", "load"], ["removals are left out", "load"],
  ["empty strings are left out", "load"], ["false is read as true", "load"], ["names are normalized", "load"],
  ["marks at deleted letters are left out", "load"], ["rows follow what is visible", "load"],
  ["marks over nothing are left out", "apply"], ["later text takes no mark from the file", "apply"],
  ["later text cannot follow a boundary", "apply"], ["later text follows what is visible", "apply"],
  ["later rows come first", "apply"], ["marks in the file win", "apply"],
]
for (const [fault, first] of faults) test(`reject a reader for which ${fault}`, async () => {
  const caught = { load: [], apply: [] }
  for (const v of every) for (const cut of cuts) {
    const [before, after] = plan(v, cut), show = (history, filed) => read(history, fault, filed)
    const wrong = history => shape(show(history, before)) !== shape(read(history))
    const at = wrong(before) ? "load" : wrong(after) ? "apply" : undefined
    const route = await run(v, cut, "rust", { show })
    if (!at) {
      passed(route)
      continue
    }
    failedAt(route, "candidate:inspect", "failed", /^difference at \$\/(state|marks|spans)/)
    const { calls } = route.processes[1]
    assert.equal(calls.filter(([{ op }]) => op === "inspect").length, at === "load" ? 1 : 2)
    caught[at].push(`${v.id} ${cut}`)
  }
  assert.ok(caught[first].length, JSON.stringify(caught))
  if (first === "apply") assert.deepEqual(caught.load, [])
})

// Changes that show just the same as the right one. A candidate that did not
// keep them from the file can only be told by what it exports.
test("reject an export rebuilt from rows that show nothing", async () => {
  for (const v of ["only-boundaries", "hidden-rows"].map(find)) {
    const [before] = plan(v, "full"), right = before.at(-1), prefix = before.slice(0, -1)
    const edits = v.id === "only-boundaries"
      ? [["x", { str: "" }, "before"], ["x", { str: "" }, "after"], ["y", { str: "" }, "both"], ["x", { null: null }, "both"], ["x", { str: "x" }, "both"]]
      : [["b", { null: null }, "both"], ["b", { bool: true }, "after"], ["c", { null: null }, "after"]]
    for (const [name, value, expand] of edits) {
      const wrong = markEdit(prefix, "aa", ["mark", ["t"], 0, 0, name, value, expand]).at(-1), shown = h => [read(h).state, read(h).marks, read(h).spans]
      assert.notEqual(wrong.bytes, right.bytes)
      assert.deepEqual(shown([...prefix, wrong]), shown(before))
      for (const call of ["candidate changes 1", "candidate changes 3"]) for (const carrier of [never, always]) {
        const route = await run(v, "full", "rust", { inject: on(call, p => p.reply.with(before.length - 1, carrier(wrong.bytes))) })
        failedAt(route, "candidate:changes", "failed", /\$\/changes/)
      }
    }
  }
})

// Each digest covers the two expanded files of one vector at seed 42, early and
// then full. Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript
// 3.6.0 (bc2d09ef52672fc7b1453d249c2995e9345ea381) both saved these bytes, after
// inflating whatever they compressed. So the files here are what those write.
const digests = {
  "typed-before": "273e0866239cc5e6", "typed-after": "52ac1bbad41fd1c1", "typed-both": "46dfdda5b6c669f7",
  "typed-none": "d3c13c7e446ed3f8", "edge-before-lesser": "8219b11643a507e4", "edge-before-greater": "ece6c0765258d4e9",
  "edge-after-lesser": "97797ec6841edcc2", "edge-after-greater": "e5a8a3b8dbdaf25a", "edge-both-lesser": "053c7ab233186ee2",
  "edge-both-greater": "d314a9df6ca057e0", "edge-none-lesser": "a8f1743b64bccc32", "edge-none-greater": "2da86e1edda861a9",
  "meet-alike-end-first": "2917ee41e2ac91c6", "meet-unlike-end-first": "42d6264136b2616f",
  "meet-alike-begin-first": "669851c065794ff5", "meet-unlike-begin-first": "994e1614fe295303",
  "stacked-lesser": "d6506690ac764bf3", "stacked-greater": "cc93aeacad089cdd", "expired-bold": "3a68a9fa487e8b0e",
  "expired-linked": "c58995f530365c64", "expired-flags": "31283df349434cdc", "hidden-children": "d59ef67a32ebfbfc",
  "boundary-children": "2250c925e4aec98f", "marks-on-marks": "b5cf8f5b133d6575", "delayed-run": "ad72fd882a7f61f0",
  "overlap-lesser": "a532764a8e9f5e44", "overlap-greater": "f36badad0b6227a4", "overlap-counter": "423c20db07315fb1",
  "nested": "c1ac902022093934", "unmark-lesser": "8039b431c1e753cf", "unmark-greater": "4b95e8671ba6ddd3",
  "neighbors": "44caad4e9ba431c2", "delete-across": "a1fcab1ed98f1c5c", "values": "159a7ecca12249ce",
  "nulls": "46cf3653813f8c83", "names": "eda47ef30ee63b5b", "name-bytes": "364cbcf7ab247d19",
  "equivalent-names": "7df8fe9663473ef5", "graphemes": "d01bd38cd3605197", "accent-at-end": "15fe0057279fc2e4",
  "replaced-0": "1f28d1f796f8e462", "replaced-1": "0dba8a22b2c0f449", "repeated": "6dfd75dbbb95daca",
  "empty-ranges": "4edb3608aed790bb", "empty-text": "753ecce112854e6d", "counter-9-10": "f23060a42a1e53e5",
  "counter-10-9": "2578093043ee37d2", "actor-prefix": "b41c3ae7f15143b1", "seeded-42": "36ae32778c79b851",
  "only-boundaries": "06facdab519f0af8", "hidden-rows": "75986dfec8120f4e", "many-pairs": "8c651843069d046c",
  "name-248": "141c64186f505b45", "name-249": "90642867b1777871", "value-254": "0410b8f7c8e96d35",
  "value-255": "ecbbe5800f43de65", "dead-tail": "ad6708b8e0095d72", "flags-late": "1d513fc29f558d92",
  "late-into-erased": "03a97a844b5e4e85",
}
// Both store the changes that are ready together before any that follow them.
function rounds(history) {
  const out = []
  while (out.length < history.length) {
    const ready = history.filter(tx => !out.includes(tx) && tx.deps.every(dep => out.some(({ hash }) => hash === dep)))
    out.push(...ready)
  }
  return out
}
const digest = list => createHash("sha256").update(list.join("")).digest("hex").slice(0, 16)
test("synthetic files expand to what both pinned products saved", () => {
  assert.deepEqual(Object.fromEntries(every.map(v => [v.id, digest(cuts.map(cut => document(rounds(plan(v, cut)[0]), { pack: plain })))])), digests)
})

// Two whole files as either product wrote them: a mark over nothing, and a
// name in a column that is just long enough to be compressed.
const pinned = {
  "only-boundaries": "856f4a8325c85ed80091010101aa01494efe8af7ed521a86a31b6f8fce3e6146a3ddb70ea5017d863147d3078fb3bd0701020302130323024003430256020d0104020411041305150521022302340242045604800102940102a50107020002017e010202007e00017f000207000102000001020100027f0000017e00027f017400020300030101027f0402077d0006000300010200017f0178000101",
  "name-249": "856f4a832426357f0099010101aa01a1b9b2b6adffe7f8e0a3ebe83b433a6a768321427f783c68a28e66138cfc055c0701020302130223024003430256020d01040204110413061505210223053402420556055701800102ad010c02000201020202007e00017f000207000103000001030100037f00000102007f027f0174000304007c01027f0201037c040701077c000116006104006360acffc99838520103130001",
}
test("files that the pinned products wrote can take the place of synthetic ones", async () => {
  for (const [id, file] of Object.entries(pinned)) for (const writer of writers) {
    const route = await run(find(id), "full", writer, { inject: on(`${writer} save 1`, () => file) })
    passed(route)
    assert.equal(route.result.file, file)
    assert.equal(route.processes[1].calls[1][0].data, file)
  }
  const packed = Buffer.from("6360acffc998385201031300", "hex")
  assert.equal(document(plan(find("name-249"), "full")[0], { pack: (table, spec, data) => data.length >= 256 ? packed : undefined }), pinned["name-249"])
  assert.equal(document(plan(find("only-boundaries"), "full")[0]), pinned["only-boundaries"])
})

// Any other order of changes, or of compression, is a file with the same history.
test("a writer may order changes and compress columns as it likes", async () => {
  for (const v of every) for (const cut of cuts) for (const pack of [plain, (table, spec, data) => deflateRawSync(data, { level: 0 })]) {
    passed(await run(v, cut, "rust", { inject: p => p.op === "save" ? document(rounds(p.history), { pack }) : undefined }))
  }
})

// The writer's text and marks look right, so only its file can show these.
const each = change => rows => rows.map((o, i) => ({ ...o, ...change(o, i, rows) }))
const swap = (name, a, b) => each(o => o[name] === a ? { [name]: b } : o[name] === b ? { [name]: a } : {})
const files = [
  ["a mark over nothing is left out", { rows: rows => rows.filter(o => o.code !== 7) }, /count/],
  ["an edge no longer expands", { rows: each(o => ({ expand: false })) }, /expansion/],
  ["the flags are at the other ends", { rows: each(o => o.code === 7 && { expand: !o.expand }) }, /expansion/],
  ["an end has the name too", { rows: each(o => o.action === "markEnd" && { name: "b" }) }, /name/],
  ["a name is missing", { rows: each(() => ({ name: null })) }, /name/],
  ["a removal is a value", { rows: each(o => o.action === "markBegin" && o.tag === 0 && { tag: 1 }) }, /operation/],
  ["an end precedes its begin", { rows: rows => rows.toSorted((a, b) => (b.action === "markEnd") - (a.action === "markEnd")) }, /./],
  ["boundaries are letters", { rows: each(o => o.code === 7 && { code: 1 }) }, /operation/],
  ["boundaries follow the head", { rows: each(o => o.action === "markEnd" && { elem: "_head" }) }, /element/],
  ["boundaries are not insertions", { rows: each(o => o.code === 7 && { insert: false }) }, /insert/],
  ["deleted letters are left out", { rows: rows => rows.filter(o => !o.links.length) }, /count/],
  ["the last change is missing", h => document(h.slice(0, -1)), /count|actors/],
  ["the changes stand in for a document", h => h.map(bytes).join(""), /./],
  ["the last change follows an older document", h => document(h.slice(0, -1)) + h.at(-1).bytes, /chunk/],
  ["the checksum is wrong", { seal: (type, body) => frame(type, body, Buffer.alloc(4)) }, /checksum/],
  ["it takes more than 4096 bytes", { pack: (table, spec, data) => table === "changes" && spec === 1 ? padded(data, 900) : undefined }, /small/, "save"],
]
for (const [name, fault, reason, stage = "witness"] of files) test(`no candidate gets a file in which ${name}`, async () => {
  const v = find("hidden-rows"), [before] = plan(v, "full"), wrong = typeof fault === "function" ? fault(before) : document(before, fault)
  assert.notEqual(wrong, document(before))
  for (const writer of writers) {
    const route = await run(v, "full", writer, { inject: on(`${writer} save 1`, () => wrong) })
    failedAt(route, `${writer}:${stage}`, "infrastructure-error", reason)
    assert.ok(!Object.hasOwn(route.result, "file") && !Object.hasOwn(route.result, "delta"))
  }
})

// Everything asked of a process, as [call, op], in the order of the calls.
const asked = ({ role, calls }) => {
  const counts = {}
  return calls.map(([{ op }]) => [`${role} ${op} ${counts[op] = (counts[op] ?? 0) + 1}`, op])
}
const damage = [
  () => [], list => list.slice(0, -1), list => [...list, list.at(-1)], list => [...list, always(list.at(-1))],
  // A change from elsewhere, a wrong checksum, a document, and two changes in one entry.
  list => [...list, scheduled[1].history[0].bytes], list => list.with(-1, frame(1, payload(list.at(-1)), Buffer.alloc(4))),
  list => list.with(-1, frame(0, payload(list.at(-1)))), list => list.with(-1, list.at(-1).repeat(2)),
]
test("an export with too little, too much or anything damaged blames its own process", async () => {
  const v = find("typed-both"), { processes } = await run(v, "early", "rust")
  let empty = 0
  for (const process of processes) for (const [call, op] of asked(process)) {
    if (op !== "changes") continue
    const { role } = process, blame = route => failedAt(route, `${role}:changes`, role === "rust" ? "infrastructure-error" : "failed")
    const [, reply] = process.calls[asked(process).findIndex(([name]) => name === call)]
    if (!reply.length) {
      empty++
      // Nothing is new at the current heads, in either form.
      const last = v.history.at(-1).bytes
      for (const list of [[v.history[0].bytes], [last], [always(last)], ["00"]]) blame(await run(v, "early", "rust", { inject: on(call, () => list) }))
    } else for (const change of damage) blame(await run(v, "early", "rust", { inject: on(call, p => change(p.reply)) }))
  }
  assert.equal(empty, 4)
  // The suffix alone is no full export, nor the whole history a suffix.
  for (const [call, list] of [["changes 3", p => p.reply.slice(-1)], ["changes 5", p => p.history.map(bytes)]]) {
    failedAt(await run(v, "early", "rust", { inject: on(`candidate ${call}`, list) }), "candidate:changes", "failed")
  }
})

test("a wrong display or reply blames its own process, and a broken judge neither", async () => {
  const v = find("typed-both")
  const refusal = properties => () => { throw Object.assign(Error("request rejected " + "x".repeat(600)), properties) }
  for (const writer of writers) for (const cut of cuts) for (const process of (await run(v, cut, writer)).processes) {
    const { role } = process, blame = role === "candidate" ? "failed" : "infrastructure-error"
    for (const [call, op] of asked(process)) {
      for (const [properties, status] of [[{ status: "failed" }, blame], [{ status: "infrastructure-error" }, "infrastructure-error"], [{}, "infrastructure-error"]]) {
        const route = await run(v, cut, writer, { inject: on(call, refusal(properties)) })
        failedAt(route, `${role}:${op}`, status, /^request rejected/)
        assert.equal(route.result.error.length, 512)
      }
      if (["reset", "create", "load", "apply"].includes(op)) failedAt(await run(v, cut, writer, { inject: on(call, () => []) }), `${role}:${op}`, blame, /^difference/)
      if (op === "inspect") for (const change of [{ marks: {} }, { spans: {} }, { marks: undefined }, { spans: undefined }, { heads: [] }, { conflicts: { "/t": {} } }]) {
        failedAt(await run(v, cut, writer, { inject: on(call, p => clone({ ...p.reply, ...change })) }), `${role}:${op}`, blame, /^difference/)
      }
    }
  }
})

test("split ranges pass only for a general reader", async () => {
  const split = p => p.op === "inspect" && p.role === "candidate" ? { ...p.reply, marks: Object.fromEntries(Object.entries(p.reply.marks).map(([path, list]) =>
    [path, list.flatMap(m => m.end - m.start > 1 ? [{ ...m, end: m.start + 1 }, { ...m, start: m.start + 1 }] : [m])])) } : undefined
  for (const cut of cuts) {
    passed(await run(find("typed-both"), cut, "rust", { profile: "core", inject: split }))
    failedAt(await run(find("typed-both"), cut, "rust", { inject: split }), "candidate:inspect", "failed", /\$\/marks/)
  }
})

const partial = all => all.map(c => all.filter(x => x !== c))
test("each process must offer the profile that was scheduled", async () => {
  const offer = (role, caps) => ({ offers: r => r === role ? caps : undefined })
  for (const caps of [[], ...partial(core), ...partial(narrow)]) for (const profile of profiles) {
    failedAt(await run(erased, "early", "rust", { profile, ...offer("candidate", caps) }), "candidate:open", "failed", /\$\/profile/)
  }
  failedAt(await run(erased, "early", "rust", offer("candidate", core)), "candidate:open", "failed", /\$\/profile/)
  failedAt(await run(erased, "early", "rust", { profile: "core", ...offer("candidate", narrow) }), "candidate:open", "failed", /\$\/profile/)
  for (const writer of writers) for (const caps of [narrow, ...partial(core)]) {
    failedAt(await run(erased, "early", writer, offer(writer, caps)), `${writer}:open`, "infrastructure-error", /\$\/profile/)
  }
  for (const caps of partial(core)) passed(await run(erased, "early", "rust", offer("candidate", [...caps, ...narrow])))
})

// A real process that replays one recorded conversation. Anything else that it
// is asked, and an early end, makes it exit unsuccessfully, as does broken.
const hello = capabilities => JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
const replay = `
  const [hello, steps, broken] = JSON.parse(process.argv[1])
  let at = -1
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (at++ < 0) return console.log(hello)
    if (at > steps.length || JSON.stringify(steps[at - 1][0]) !== line) process.exit(3)
    console.log(JSON.stringify({ ok: steps[at - 1][1] }))
  }).on("close", () => { process.exitCode = at !== steps.length && at > 0 ? 4 : broken ? 1 : 0 })`
const product = (capabilities, calls = [], broken = false) =>
  ({ version: "1", command: [process.execPath, "-e", replay, JSON.stringify([hello(capabilities), calls, broken])] })
test("the candidate is a second process, and each must exit cleanly", async () => {
  for (const [cut, writer] of [["early", "rust"], ["full", "javascript"]]) {
    const recorded = await run(erased, cut, writer, { carrier: always }), [first, second] = recorded.processes
    const live = (brokenWriter, brokenCandidate, calls = second.calls) => run(erased, cut, writer, { peers: {
      [writer]: product(core, first.calls, brokenWriter), candidate: product(narrow, calls, brokenCandidate), profile: "mark-documents" } })
    assert.deepEqual((await live()).result, recorded.result)
    for (const [broken, role, status] of [[[true, false], writer, "infrastructure-error"], [[false, true], "candidate", "failed"]]) {
      const { result: r } = await live(...broken)
      assert.deepEqual([r.status, r.stage], [status, `${role}:exit`], r.error)
      // What the writer said is evidence even if it then failed to exit.
      assert.deepEqual([r.file, r.delta], [recorded.result.file, recorded.result.delta])
    }
    const wrong = clone(second.calls)
    wrong.findLast(([{ op }]) => op === "inspect")[1].spans = {}
    const { result: r } = await live(false, false, wrong)
    assert.deepEqual([r.status, r.stage], ["failed", "candidate:inspect"])
    // One that can only reset quits when it gets the file.
    const { result: refused } = await live(false, false, second.calls.slice(0, 1))
    assert.deepEqual([refused.status, refused.stage], ["failed", "candidate:load"])
  }
})

test("neither reading marks alone, partial core nor another document profile opts in", async () => {
  for (const capabilities of [[], ["root-text-splices@1", "root-text-documents@1"], ["root-text-mark-read@1", "root-text-documents@1"],
    ["root-text-mark-read@1", "root-text-mark-documents@2"], ...partial(narrow), ...partial(core)]) {
    const report = await markDocuments("control", product(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["mark-documents", "unsupported", []], report.error)
    for (const field of ["passed", "scheduled"]) assert.ok(!Object.hasOwn(report, field))
  }
  const report = await markDocuments("control", { ...product(narrow), version: "2" }, 42)
  assert.deepEqual([report.status, report.results], ["infrastructure-error", []])
})

test("the command never passes an ineligible adapter and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "mark-documents-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: product(narrow.slice(0, 1)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "mark-documents", ...args], { encoding: "utf8", cwd: new URL("..", import.meta.url), maxBuffer: 2 ** 26 })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "mark-documents", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, clone(markDocumentVectors(7)))
    assert.equal(report.evidenceSha256, createHash("sha256").update(JSON.stringify(report.evidence)).digest("hex"))
    for (const args of [[], ["erased", ...common], [...common, "--count", "2"], [...common, "--seed", "-1"]]) {
      const refused = cli(...args)
      assert.deepEqual([refused.status, refused.stdout], [2, ""], args.join(" "))
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})
