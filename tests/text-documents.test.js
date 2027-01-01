import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, deflateSync, inflateRawSync } from "node:zlib"
import { inspectFile } from "../runner/format.js"
import { textDocumentRoute, textDocuments, textDocumentVectors } from "../runner/text-documents.js"
import { textCut, textEdit } from "../runner/text-model.js"
import { spliceVectors } from "../runner/text-splices.js"

const core = ["core@1", "binary@1", "text@1", "changes@1", "conflicts@1"]
const narrow = ["root-text-splices@1", "root-text-documents@1"]
const files = ["base", "right", "joined", "next", "last", "fresh"]
const labels = ["prepare", "left", "right", "late", "join", "next", "merge", "fresh", "return"]
// The processes that save each file, load it and belong to the reader.
const savedBy = [0, 2, 4, 5, 6, 7], loadedBy = [[1, 2], [3, 4], [5], [6], [7], [8]], readers = [1, 2, 5, 7]
const writers = ["candidate", "rust"]
const other = role => role === "rust" ? "candidate" : "rust"
const roleAt = (at, writer) => readers.includes(at) ? other(writer) : writer
// Which role writes, so that the candidate is the process at an index.
const writerFor = at => readers.includes(at) ? "rust" : "candidate"
const bytes = tx => tx.bytes
const heads = history => textCut(history).observation.heads
const actorsOf = v => [v.leftActor ?? "bb", v.rightActor ?? "bc"]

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
function document(history, { at = 0, pack = large, rows: editRows = x => x, changes: editChanges = x => x,
  heads: editHeads = x => x, actors: editActors = x => x, index: editIndex = x => x, tail = [], seal = frame } = {}) {
  const actors = editActors([...new Set(history.map(tx => tx.actor))].sort())
  const ref = id => [actors.indexOf(id.split("@")[1]), Number(id.split("@")[0])]
  const ascending = (x, y) => {
    const [a, b] = [ref(x), ref(y)]
    return a[1] - b[1] || a[0] - b[0]
  }
  const ops = history.flatMap(tx => tx.ops)
  const subtree = elem => ops.filter(o => o.action === "insert" && o.elem === elem).sort((a, b) => ascending(b.id, a.id))
    .flatMap(o => [o, ...subtree(o.id)])
  const walked = [...ops.filter(o => o.action === "makeText"), ...subtree("_head")].map(o => ({
    ...o, insert: o.action === "insert", code: o.action === "makeText" ? 4 : 1, tag: o.value ? 6 : 0, text: o.value?.str ?? "",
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

const vectors = textDocumentVectors(42)
const find = id => id === mixed.id ? mixed : vectors.find(v => v.id === id)
const splice = key => ([index, count, insert]) => ["splice", [key], index, count, insert]

// Small enough to work by hand. The base hides one of two equal letters, each
// branch hides a character that the other one types after, and the accent is a
// scalar of its own. Every edit but one has an effect.
const mixed = (() => {
  const key = "a/~", s = splice(key)
  const base = [["put", [key], { text: "xx💡" }], s([2, 0, "e\u0301"]), s([0, 1, ""])].reduce((h, edit) => textEdit(h, "aa", edit), [])
  return { id: "mixed", rightActor: "bb00", base, input: base.map(bytes),
    left: [[0, 1, "L"], [4, 0, "."]].map(s), right: [[1, 0, "R"], [0, 0, ""], [4, 1, ""]].map(s),
    next: s([1, 1, "N"]), late: s([1, 0, "r"]), last: s([3, 2, "💡"]), fresh: s([0, 3, ""]) }
})()
const every = [mixed, ...vectors]

// What each of the nine processes is asked, derived here rather than taken from
// the route: [request, its fields, the stage it belongs to, the history then].
// Files and deliveries are compared separately, with what was actually returned.
const plans = new Map()
function plan(v) {
  if (plans.has(v)) return plans.get(v)
  const [a, b] = actorsOf(v), branch = (history, actor, edits) => edits.reduce((all, edit) => [...all, textEdit(all.at(-1), actor, edit)], [history])
  const check = (key, h) => [["inspect", {}, key + ":inspect", h], ["changes", { since: [] }, key + ":changes", h]]
  const load = (actor, key, h) => [["load", { actor }, "load", h], ...check(key, h)]
  const apply = (key, before, h) => [...h.length > before.length ? [["apply", {}, "apply", h]] : [], ...check(key, h)]
  const author = (edit, key, before, h) => [["edit", { do: [edit] }, "edit", h],
    ["delta", { since: heads(before) }, key + ":delta", h.slice(before.length)], ...check(key, h)]
  const save = (key, h) => [["save", {}, key + ":save", h]]
  const { base } = v, left = branch(base, a, v.left), rights = branch(base, b, v.right), right = rights.at(-1)
  const late = textEdit(right, b, v.late), joined = [...right, ...left.at(-1).slice(base.length)], next = textEdit(joined, a, v.next)
  const merged = [...next, ...late.slice(right.length)], last = textEdit(merged, b, v.last), fresh = textEdit(last, a, v.fresh)
  const result = { cuts: { base, right, joined, next, last, fresh }, late, merged, steps: [
    [["create", { actor: "ff" }, "create", []], ...apply("base", [], base), ...save("base", base)],
    [...load(a, "base", base), ...v.left.flatMap((edit, i) => author(edit, "left" + i, left[i], left[i + 1]))],
    [...load(b, "base", base), ...v.right.flatMap((edit, i) => author(edit, "right" + i, rights[i], rights[i + 1])), ...save("right", right)],
    [...load(b, "right", right), ...author(v.late, "late", right, late)],
    [...load("ff", "right", right), ...apply("joined", right, joined), ...save("joined", joined)],
    [...load(a, "joined", joined), ...author(v.next, "next", joined, next), ...save("next", next)],
    [...load(b, "next", next), ...apply("merged", next, merged), ...author(v.last, "last", merged, last), ...save("last", last)],
    [...load(a, "last", last), ...author(v.fresh, "fresh", last, fresh), ...save("fresh", fresh)],
    load("ff", "fresh", fresh),
  ].map(steps => [["reset", {}, "reset"], ...steps]) }
  plans.set(v, result)
  return result
}
// The same requests, each named by its count within its process.
function requests(v) {
  return plan(v).steps.flatMap((steps, at) => {
    const counts = {}
    return steps.map(([op, fields, stage, history]) => {
      counts[op] = (counts[op] ?? 0) + 1
      return { at, op, call: `${op} ${counts[op]}`, stage, history }
    })
  })
}

// Synthetic processes, never two at once. A process knows only a file that one
// before it saved and the changes that others exported. Faults replace a reply
// (inject) or the edit that is carried out (aim).
async function run(v, writer, { profile = "text-documents", carrier = threshold, pack = large, spans = false,
  inject = () => {}, aim = () => {}, offers = () => {}, peers } = {}) {
  const processes = [], saved = [], held = new Map(), known = new Map(v.base.map(tx => [tx.bytes, tx]))
  let active = false
  async function session(role, visit) {
    assert.equal(active, false, "opened a process before the last one closed")
    active = true
    const at = processes.length, counts = {}
    const process = { role, trace: [], calls: [], reads: [], loaded: [], delivered: [], exported: [] }
    processes.push(process)
    const capabilities = offers(role, at) ?? (role === "rust" || profile === "core" ? core : narrow)
    let history, before
    try {
      await visit({ capabilities, call: async request => {
        let { op, doc, data, ...fields } = request, reply = null
        assert.equal(doc, op === "reset" ? undefined : "a")
        if (op === "create" || op === "load") {
          assert.equal(history, undefined)
          process.actor = fields.actor
          history = []
          if (op === "load") {
            assert.ok(held.has(data), "loaded a file that nobody saved")
            process.loaded.push(data)
            history = held.get(data)
          }
        } else if (op === "apply") {
          process.delivered.push(...data)
          for (const hex of data) {
            const tx = known.get(canonical(hex))
            assert.ok(tx && !history.includes(tx), "delivered an unknown change, or one twice")
            assert.ok(tx.deps.every(dep => history.some(({ hash }) => hash === dep)), "delivered a change before its dependency")
            history = [...history, tx]
          }
        } else if (op === "edit") {
          assert.equal(fields.do.length, 1)
          before = history
          history = textEdit(before, process.actor, aim({ at, role, edit: fields.do[0], history }) ?? fields.do[0])
          for (const tx of history.slice(before.length)) known.set(tx.bytes, tx)
        } else if (op === "inspect") {
          reply = textCut(history).observation
          const [[path], [{ text }]] = [Object.keys(reply.objects), Object.values(reply.state)]
          process.reads.push(text)
          if (spans) reply = { ...reply, marks: {}, spans: text ? { [path]: [{ text }] } : {} }
        } else if (op === "changes") {
          let list = history
          if (fields.since.length) {
            list = history.slice(before.length)
            op = "delta"
          }
          reply = list.map(tx => carrier(tx.bytes, at))
        } else if (op === "save") reply = document(history, { at, pack })
        else assert.equal(op, "reset")
        process.trace.push([op, fields])
        counts[op] = (counts[op] ?? 0) + 1
        reply = inject({ role, at, op, call: `${op} ${counts[op]}`, reply, history, before, saved }) ?? reply
        process.calls.push([request, reply])
        if (op === "delta") process.exported.push(reply)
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
  const result = await textDocumentRoute(peers ?? { candidate: "candidate", rust: "rust", profile }, v, "right-first",
    writer, other(writer), peers ? undefined : session)
  return { processes, saved, result }
}
const passed = ({ result: r }) => assert.equal(r.status, "passed", `${r.id} ${r.writer} ${r.stage}: ${r.error}`)
const failedAt = ({ result: r }, stage, status = "failed") => assert.deepEqual([r.status, r.stage], [status, stage], `${r.id}: ${r.error}`)
const on = (at, call, fault) => p => p.at === at && p.call === call ? fault(p) : undefined

test("six files and nine processes follow the schedule in both roles and with both profiles", async () => {
  for (const v of every) for (const writer of writers) for (const profile of ["text-documents", "core"]) {
    const route = await run(v, writer, { profile }), { processes, result: r } = route
    passed(route)
    assert.deepEqual([r.id, r.order, r.writer, r.reader], [v.id, "right-first", writer, other(writer)])
    assert.deepEqual(processes.map(p => p.role), labels.map((_, at) => roleAt(at, writer)))
    // An edit without effect is still asked for, but there is nothing to deliver.
    assert.deepEqual(processes.map(p => p.trace), plan(v).steps.map(steps => steps.map(([op, fields]) => [op, fields])))
  }
})

test("each process gets the actual file and changes that another returned", async () => {
  for (const v of every) for (const writer of writers) for (const carrier of [distinct, threshold, always, never]) {
    const route = await run(v, writer, { carrier, pack: carrier === distinct ? marked : large }), { processes, saved, result: r } = route
    passed(route)
    assert.deepEqual(Object.entries(r.saves), files.map((key, i) => [key, saved[i]]))
    const loads = labels.map((_, at) => loadedBy.flatMap((by, i) => by.includes(at) ? [saved[i]] : []))
    assert.deepEqual(processes.map(p => p.loaded), loads)
    const left = processes[1].exported.flat(), late = processes[3].exported.flat(), none = []
    assert.deepEqual(processes.map(p => p.delivered), [v.input, none, none, none, left, none, late, none, none])
    // The evidence is each delta as its author exported it, even if empty.
    const keys = [...v.left.map((_, i) => "left" + i), ...v.right.map((_, i) => "right" + i), "late", "next", "last", "fresh"]
    assert.deepEqual(keys.map(key => r[key]), processes.flatMap(p => p.exported))
    if (carrier !== distinct) continue
    // No two files or carriers agree here, so a mix-up could not pass unseen.
    assert.equal(new Set(saved).size, files.length)
    assert.ok([...left, ...late].every(hex => typeOf(hex) === 2 && hex !== always(canonical(hex))))
  }
})

test("a resumed author continues its own sequence, and late knows its own branch alone", () => {
  for (const v of every) {
    const { cuts, late, merged } = plan(v), [a, b] = actorsOf(v)
    for (const [actor, before, after] of [[b, cuts.right, late], [a, cuts.joined, cuts.next], [b, merged, cuts.last], [a, cuts.last, cuts.fresh]]) {
      for (const tx of after.slice(before.length)) {
        assert.deepEqual([tx.actor, tx.seq], [actor, before.filter(tx => tx.actor === actor).length + 1])
        assert.deepEqual(tx.deps, heads(before))
      }
    }
    assert.ok(late.every(tx => tx.actor !== a || v.base.includes(tx)))
  }
})

// Worked by hand from the splices, without the model. Later counters come first
// at one gap, and hidden characters keep what was typed after them in place.
const many = "💡".repeat(62), run127 = "x".repeat(127), run252 = "x".repeat(252) + "💡", e = "e\u0301"
for (const [name, ...expected] of [
  ["mixed", [`x${e}💡`], [`x${e}💡`, `L${e}💡`, `L${e}💡.`], [`x${e}💡`, `xR${e}💡`, `xR${e}💡`, `xR${e}`], [`xR${e}`, `xrR${e}`],
    [`xR${e}`, `LR${e}.`], [`LR${e}.`, `LN${e}.`], [`LN${e}.`, `LNr${e}.`, "LNr💡."], ["LNr💡.", "💡."], ["💡."]],
  ["bare", [""], [""], [""], ["", "b"], ["", ""], ["", "a"], ["a", "ba", ""], ["", "c"], ["c"]],
  ["column-edge", [`💡${many}abc`], [`💡${many}abc`, many + "abc"], [`💡${many}abc`, `💡${many}abcx`], [`💡${many}abcx`, `💡y${many}abcx`],
    [`💡${many}abcx`, many + "abcx"], [many + "abcx", many + "abc"], [many + "abc", `y${many}abc`, `z${many}abc`],
    [`z${many}abc`, `z!${many.slice(2)}abc`], [`z!${many.slice(2)}abc`]],
  ["many-deletes", ["ad"], ["ad", "d"], ["ad", "a"], ["a", "aL"], ["a", ""], ["", "N"], ["N", "NL", ""], ["", "F"], ["F"]],
  // R stays between two other children of the hidden b, and L at the end.
  ["tombstone-family", ["abc"], ["abc", "abc.", "abAc.", "aAc."], ["abc"], ["abc", "abRc"], ["abc", "aAc."],
    ["aAc.", "aAcN."], ["aAcN.", "aARcN.", "aAcN."], ["aAcN.", "aAFcN."], ["aAFcN."]],
  ["tombstone-tail", ["abc"], ["abc", "a"], ["abc", "abcR", "abc"], ["abc", "abcL"], ["abc", "a"],
    ["a", "aN"], ["aN", "aNL", "aL"], ["aL", "aLF"], ["aLF"]],
  ["shared-crossing", [run127], [run127, ""], [run127, "x"], ["x", ""], ["x", ""], ["", "N"], ["N", "N", "x"], ["x", ""], [""]],
  ["full-history", [run252], [run252, ""], [run252], [run252, run252 + "l"], [run252, ""], ["", "n"], ["n", "nl", ""], ["", "!"], ["!"]],
  // Two edits without effect at two heads, each between a load and a save.
  ["no-ops", [""], ["", "", "ab"], ["", "cd", "cd"], ["cd", ""], ["cd", "cdab"], ["cdab", "cdab"], ["cdab", "ab", "ab"], ["ab", "ab!"], ["ab!"]],
]) test(`hand-worked texts: ${name}`, async () => {
  for (const writer of writers) {
    const route = await run(find(name), writer)
    passed(route)
    assert.deepEqual(route.processes.map(p => p.reads), expected)
  }
})

// The expanded size of every column of a file.
function sizes(history) {
  const all = {}
  document(history, { pack: (table, spec, data) => void (all[`${table} 0x${spec.toString(16)}`] = data.length) })
  return all
}

test("seven vectors are added, for empty texts, hidden anchors, column sizes, shared deletions and a full history", () => {
  const shared = spliceVectors(42)
  assert.deepEqual(vectors.slice(0, shared.length), shared)
  assert.deepEqual(vectors.slice(shared.length).map(v => v.id), ["bare", "column-edge", "many-deletes",
    "tombstone-family", "tombstone-tail", "shared-crossing", "full-history"])
  assert.equal(new Set(every.map(v => v.id)).size, every.length)
  for (const v of vectors.slice(shared.length)) assert.deepEqual(v.input, v.base.map(bytes))
  const cuts = name => files.map(key => plan(find(name)).cuts[key])
  const links = history => history.flatMap(tx => tx.ops).filter(op => op.action === "del").map(op => op.pred[0])

  assert.ok(!("operations 0x57" in sizes(cuts("bare")[2])))
  // Products compress a column from 256 bytes. No other column comes near.
  assert.deepEqual(cuts("column-edge").map(h => sizes(h)["operations 0x57"]), [255, 256, 256, 256, 258, 259])
  for (const h of cuts("column-edge")) assert.ok(Object.entries(sizes(h)).every(([name, n]) => name === "operations 0x57" || n < 100))

  const [twelve] = cuts("many-deletes")
  assert.deepEqual(["3@aa", "4@aa"].map(id => links(twelve).filter(x => x === id).length), [12, 12])
  assert.equal(new Set(twelve.map(tx => tx.actor)).size, 13)

  // Both anchors were deleted elsewhere by the time these arrive.
  for (const [name, anchor] of [["tombstone-family", "3@aa"], ["tombstone-tail", "4@aa"]]) {
    const { cuts: { joined }, late } = plan(find(name))
    assert.equal(late.at(-1).ops[0].elem, anchor)
    assert.ok(links(joined).includes(anchor))
  }

  // Of the two columns of successors, one reaches 256 bytes before the other.
  const crossing = cuts("shared-crossing").map(sizes)
  assert.deepEqual(crossing.map(s => [s["operations 0x81"], s["operations 0x83"]]),
    [[undefined, undefined], [3, 6], [255, 256], [255, 256], [257, 259], [258, 260]])
  for (const s of crossing) assert.ok(Object.entries(s).every(([name, n]) => /0x8[13]$/.test(name) || n < 256))

  // One change creates 254 rows, and one that the file must infer has no row.
  const full = cuts("full-history"), ops = full.at(-1).flatMap(tx => tx.ops)
  assert.deepEqual([full[0].length, full[0][0].ops.length, links(full[2]).length], [1, 254, 253])
  assert.deepEqual([ops.length, ops.filter(op => op.action !== "del").length, full.at(-1).length], [512, 257, 6])
})

// Each digest covers the six expanded files of one vector at seed 42. In both
// roles, Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and JavaScript
// 3.6.0 (bc2d09ef52672fc7b1453d249c2995e9345ea381) saved these bytes, after
// inflating whatever they compressed. So the files here are what those write.
const digests = {
  "forward-runs": "95ec5068498e7725", "backward-runs": "8c2960cd9ca4cdce", "published-run": "502becb6be0c951e",
  "replace-words": "1980e8169f2d6ad5", "replace-same": "1d1869185a9d3aea", "typed-inside": "57003a6e4df17507",
  "replaced": "8f0c54e07ee799b7", "deleted-then-typed": "12d91efee991e674", "equal-delete-0": "f061c0ad27dc7c06",
  "equal-delete-1": "e4dd82b2cbbde733", "equal-greater-0": "8c2858e7290d8b5e", "equal-greater-1": "08c1c7fcfda19c32",
  "equal-lesser-0": "0cea82ead2a7734b", "equal-lesser-1": "d6f78c6db8882848", "hidden-anchor": "b004b475ec6dac56",
  "emptied": "ce51d01e0f6e9832", "typed-and-erased": "aed4afb4186875f6", "overlapping-deletes": "363a6fd7e7346265",
  "counter-9-10": "c2b99212355cad77", "counter-63-64": "ead8f0ae5beb4c32", "astral": "cc94b175843c2e3b",
  "spellings": "3357f6ce7a2ec01b", "joiners": "bb321c1df841cdcd", "exact-scalars": "1f88d2a221281eb8", "no-ops": "0cec8e8c5db32f41",
  "both-ends": "709258e8b8aa627e", "edited-base": "1e33a333d7869e77", "size-256": "b85017fc17d8687e", "size-257": "27e1e72c906842e8",
  "seeded-42": "98c24e1b678747b0", "bare": "a72a8e292aafc48a", "column-edge": "9f5d7c1f9a97a8ba", "many-deletes": "d5b52fa2a4d793d8",
  "tombstone-family": "576c2846123c1d1c", "tombstone-tail": "298d49286c4449ce", "shared-crossing": "920b978d45da7f8a",
  "full-history": "f17f8ad7f018bc2d",
}
const digest = list => createHash("sha256").update(list.join("")).digest("hex").slice(0, 16)
test("synthetic files expand to what both pinned products saved", () => {
  assert.deepEqual(Object.fromEntries(vectors.map(v => [v.id, digest(files.map(key => document(plan(v).cuts[key], { pack: plain })))])), digests)
})

// Two files just as Rust 0.13.0 wrote them, byte for byte the same as from
// JavaScript 3.6.0: the base of full-history with its compressed text, and the
// last file of no-ops, which is plain.
const pinned = {
  "full-history": ["base", "856f4a83ceafbef20098010101aa01fd35bc2a7253a8bad2be0df33f684eadc4b468028dfc98928c6140a21bce5ad1060102030213032302400256020c01050205110513081506210323033403420556075f0a8001037f007f017ffe017f007f007f070001fd01000001fd01010002fc010000017e0002fb01017f017400fd01fe0100fe010101fd017f04fd01017f00fc01167f46aba818b9e0c3fc490b01fe010000"],
  "no-ops": ["fresh", "856f4a83ddcf613800bc010301aa01bb01bc01add661c1d787c5ae4531dd7eec86873cd294b5c39f5126c0220e3aeef765ec9c0701060307130623024006430456020e010402041108130815052106230634024204560457058001068101028301037b00020102017f0102007e01007b010200020105007f0003017f02020003010507000105000001050100027f020001020100017b00027e02017f017400057f000202030103017d7f010301057f0405017f00051663646162217f000201030002027e040104"],
}
test("files that the pinned products wrote can take the place of synthetic ones", async () => {
  const packed = Buffer.from("aba818b9e0c3fc490b01", "hex")
  assert.equal(inflateRawSync(packed).toString(), run252)
  for (const [name, [key, hex]] of Object.entries(pinned)) {
    const v = find(name), i = files.indexOf(key), at = savedBy[i]
    assert.equal(document(plan(v).cuts[key], { pack: (table, spec) => name === "full-history" && spec === 0x57 ? packed : undefined }), hex)
    for (const writer of writers) {
      const route = await run(v, writer, { inject: on(at, "save 1", () => hex) })
      passed(route)
      assert.equal(route.result.saves[key], hex)
      for (const by of loadedBy[i]) assert.deepEqual(route.processes[by].loaded, [hex])
    }
  }
})

test("any seed passes, and changes only its own vector", async () => {
  for (const seed of [0, 1, 7, 2 ** 31 - 1]) {
    const all = textDocumentVectors(seed), i = all.findIndex(v => v.id === `seeded-${seed}`)
    assert.deepEqual(textDocumentVectors(seed), all)
    assert.deepEqual(all.toSpliced(i, 1), vectors.toSpliced(i, 1))
    for (const writer of writers) passed(await run(all[i], writer))
  }
})

test("which columns are compressed is not judged, nor how well", async () => {
  const at = level => (table, spec, data) => deflateRawSync(data, { level })
  for (const pack of [plain, at(0), at(9)]) for (const v of every) for (const writer of writers) passed(await run(v, writer, { pack }))
  const { cuts } = plan(mixed)
  for (const [i, key] of files.entries()) for (const name of Object.keys(sizes(cuts[key]))) {
    const pack = (table, spec, data) => name === `${table} 0x${spec.toString(16)}` ? deflateRawSync(data) : undefined
    passed(await run(mixed, writerFor(savedBy[i]), { inject: on(savedBy[i], "save 1", p => document(p.history, { pack })) }))
  }
})

test("changes may be stored and exported in another dependency order", async () => {
  const sorted = history => history.toSorted((a, b) => a.start - b.start || (a.actor < b.actor ? -1 : 1))
  for (const v of every) for (const writer of writers) {
    const route = await run(v, writer, { inject: p => p.op === "save" ? document(sorted(p.history))
      : p.call.startsWith("changes") ? sorted(p.history).map(tx => threshold(tx.bytes)) : undefined })
    passed(route)
    if (v === mixed) assert.notEqual(route.saved[2], document(plan(v).cuts.joined))
  }
})

// Files that each break one thing about the history and are otherwise sound. Many
// show the right text, so nothing that only looks at the text could refuse them.
const hidden = o => o.links.length > 0
const lastChange = change => all => all.with(-1, { ...all.at(-1), ...change(all.at(-1), all) })
const each = change => rows => rows.map((o, i) => ({ ...o, ...change(o, rows, i) }))
const scalars = change => each(o => o.insert && change(o))
// Join the letter and its accent, as one scalar per grapheme would.
const cluster = text => rows => {
  const at = rows.findIndex(o => o.text === "e")
  return rows.toSpliced(at, 2, { ...rows[at], text })
}
const visibleAnchor = each((o, rows) => {
  let elem = o.elem, row
  while ((row = rows.find(x => x.id === elem)) && hidden(row)) elem = row.elem
  return { elem }
})
const swapDeletion = rows => {
  const [a, b] = rows.flatMap((o, i) => o.text === "x" ? [i] : [])
  return rows.with(a, { ...rows[a], links: rows[b].links }).with(b, { ...rows[b], links: rows[a].links })
}
const column = (wanted, change) => ({ pack: (table, spec, data) => table === "operations" && spec === wanted ? change(data) : undefined })
const text = change => column(0x57, change)
// Files whose newest change joins two heads, and the one that has two heads.
const joins = ["next", "last"], tipped = ["joined"]
const mutations = [
  // Hidden characters and deletions.
  ["deleted characters are left out", { rows: all => all.filter(o => !hidden(o)) }, /operation count/],
  ["deleted characters have no content", { rows: each(o => hidden(o) && { text: "" }) }, /wrong operation/],
  ["deletions are forgotten", { rows: each(() => ({ links: [] })) }, /successor count/],
  ["a deletion is at the other of two equal letters", { rows: swapDeletion }, /successor/],
  ["the newest deletion is forgotten", { rows: each((o, rows) => {
    const newest = rows.flatMap(x => x.links).at(-1)
    return { links: o.links.filter(id => id !== newest) }
  }) }, /successor count/],
  ["characters follow what was visible", { rows: visibleAnchor }, /wrong element/],
  // Order, identity and content.
  ["characters are in the order they were typed", { rows: ([first, ...rest], ascending) => [first, ...rest.sort((a, b) => ascending(a.id, b.id))] }, /expected insert/],
  ["a letter and its accent are one element", { rows: cluster("e\u0301") }, /operation count/],
  ["a letter and its accent are composed", { rows: cluster("\u00e9") }, /operation count/],
  ["an astral scalar is replaced", { rows: scalars(o => o.text === "💡" && { text: "\ufffd" }) }, /wrong operation/],
  ["one letter is changed", { rows: scalars(o => o.text === "x" && { text: "X" }) }, /wrong value/],
  ["characters are bytes", { rows: scalars(() => ({ tag: 7 })) }, /wrong operation/],
  ["characters are not insertions", { rows: scalars(() => ({ insert: false })) }, /insert flag/],
  ["the text is a list", { rows: each(o => o.code === 4 && { code: 2 }) }, /wrong operation/],
  ["the key is escaped", { rows: each(o => o.key && { key: "a~1~0" }) }, /wrong key/],
  // Changes, heads and actors.
  ["the last operation number is too high", { changes: lastChange(c => ({ maxOp: c.maxOp + 1 })) }, /wrong maximum/],
  ["a change has a date", { changes: lastChange(() => ({ time: 1 })) }, /time/],
  ["a change has no dependencies", { changes: lastChange(() => ({ deps: [] })) }, /wrong dependencies/],
  ["a change also names an earlier ancestor", { changes: lastChange(c => ({ deps: [0, ...c.deps] })) }, /wrong dependencies/],
  ["a join has lost one side", { changes: lastChange(c => ({ deps: c.deps.slice(1) })) }, /wrong dependencies/, joins],
  ["dependencies are in another order", { changes: lastChange(c => ({ deps: c.deps.toReversed() })) }, /dependency order/, joins],
  ["a head is missing", { heads: all => all.slice(1) }, /head/],
  ["only one of two heads is kept", { heads: all => all.slice(0, 1) }, /head/, tipped],
  ["an older change is the head", { heads: () => [mixed.base[0].hash] }, /head/],
  ["a head has another position", { index: all => all.with(0, 0) }, /head index/],
  ["an actor is listed without a change", { actors: all => [...all, "dd"] }, /actors/],
  // The chunk and its columns. These do break rules of the format itself.
  ["the checksum is wrong", { seal: (type, body) => frame(type, body, Buffer.alloc(4)) }, /chunk-checksum/, , ["chunk-checksum"]],
  ["the body is cut short", { seal: (type, body) => frame(type, body.subarray(0, -6)) }, /./, , ["readable"]],
  ["a byte follows the body", { tail: [0] }, /trailing/],
  ["a compressed column is not compressed", text(data => data), /malformed/, , ["readable"]],
  ["a compressed column is cut short", text(data => deflateRawSync(data).subarray(0, -1)), /malformed/, , ["readable"]],
  ["a compressed column has a zlib header", text(data => deflateSync(data)), /malformed/, , ["readable"]],
  ["bytes follow a compressed column", text(data => cat(deflateRawSync(data), [0])), /trailing/],
  ["a compressed column lacks its last byte", text(data => deflateRawSync(data.subarray(0, -1))), /wrong value|UTF-8/, , ["value-length"]],
  // Whole files that hold the same history, but not as one document.
  ["the last change follows an older document", h => document(h.slice(0, -1)) + h.at(-1).bytes, /chunk/],
  ["changes stand in for a document", h => h.map(bytes).join(""), /chunk/],
  ["the document comes twice", h => document(h).repeat(2), /chunk/],
]
for (const [name, fault, reason, where = files, rules = []] of mutations) test(`reject every save in which ${name}`, async () => {
  for (const key of where) {
    const history = plan(mixed).cuts[key], at = savedBy[files.indexOf(key)]
    const wrong = typeof fault === "function" ? fault(history) : document(history, fault)
    assert.notEqual(wrong, document(history))
    assert.deepEqual([...inspectFile(Buffer.from(wrong, "hex")).broken], rules)
    const route = await run(mixed, writerFor(at), { inject: on(at, "save 1", () => wrong) })
    failedAt(route, `candidate:${labels[at]}:${key}:witness`)
    assert.match(route.result.error, reason)
    // It is kept as evidence, but no process ever loads it.
    assert.deepEqual(Object.values(route.result.saves), route.saved)
    assert.equal(route.saved.at(-1), wrong)
    assert.equal(route.processes.length, at + 1)
  }
})

test("no file of a route can stand in for another that has a different history", async () => {
  for (const v of every) for (const [i, key] of files.entries()) for (const stale of files.slice(0, i)) {
    const { cuts } = plan(v), at = savedBy[i], wrong = document(cuts[stale])
    const route = await run(v, writerFor(at), { inject: on(at, "save 1", () => wrong) })
    if (cuts[key].length === cuts[stale].length) passed(route)
    else failedAt(route, `candidate:${labels[at]}:${key}:witness`)
  }
})

test("each of several deletions of one character is kept, in the order of their IDs", async () => {
  const change = f => ({ rows: each(o => o.links.length > 1 && { links: f(o.links) }) })
  for (const [name, keys] of [["many-deletes", files], ["shared-crossing", files.slice(2)]]) for (const key of keys) {
    for (const [fault, reason] of [[links => links.slice(0, 1), /successor count/], [links => links.slice(1), /successor count/],
      [links => links.toReversed(), /successor order/], [links => links.with(0, links[1]), /wrong successors/]]) {
      const v = find(name), at = savedBy[files.indexOf(key)], wrong = document(plan(v).cuts[key], change(fault))
      assert.deepEqual([...inspectFile(Buffer.from(wrong, "hex")).broken], [])
      const route = await run(v, writerFor(at), { inject: on(at, "save 1", () => wrong) })
      failedAt(route, `candidate:${labels[at]}:${key}:witness`)
      assert.match(route.result.error, reason)
    }
  }
})

test("a save may take 4096 bytes and no more", async () => {
  const fill = n => p => document(p.history, { pack: (table, spec, data) => table === "changes" && spec === 1 ? padded(data, n) : undefined })
  const size = n => fill(n)({ history: mixed.base }).length / 2
  let n = 800
  while (size(n) > 4096) n--
  while (size(n + 1) <= 4096) n++
  // Each block adds five bytes, so these are the two sizes on either side.
  assert.ok(size(n) > 4091)
  passed(await run(mixed, "candidate", { inject: on(0, "save 1", fill(n)) }))
  const route = await run(mixed, "candidate", { inject: on(0, "save 1", fill(n + 1)) })
  failedAt(route, "candidate:prepare:base:save")
  assert.match(route.result.error, /evidence budget/)
  assert.deepEqual(route.result.saves, {})
})

test("a delta too long to keep as evidence is still delivered as it was exported", async () => {
  for (const [at, call, key, to] of [[1, "delta 1", "left0", 4], [3, "delta 1", "late", 6]]) for (const [n, kept] of [[700, true], [900, false]]) {
    let sent
    const route = await run(mixed, writerFor(at), { inject: on(at, call, p => sent = p.reply.map(pad(n))) })
    passed(route)
    assert.equal(sent[0].length <= 8192, kept)
    assert.deepEqual(route.result[key], kept ? sent : null)
    assert.equal(route.processes[to].delivered[0], sent[0])
  }
})

test("reject a missing, repeated, altered or misframed change in every export", async () => {
  const body = hex => payload(canonical(hex))
  function altered(list) {
    const data = Buffer.from(body(list.at(-1)))
    data[data.length - 1] ^= 1
    return list.with(-1, frame(1, data))
  }
  const damage = [
    [list => list.slice(0, -1), /^difference at/], [list => [...list, list.at(-1)], /^difference at/], [altered, /^difference at/],
    [list => list.with(-1, frame(0, body(list.at(-1)))), /chunk type/],
    // A compressed change has the checksum of the plain one.
    [list => list.with(-1, frame(2, deflateRawSync(body(list.at(-1))))), /chunk-checksum/],
    [list => list.with(-1, list.at(-1) + "00"), /one chunk/],
  ]
  let faults = 0
  for (const { at, op, call, stage, history } of requests(mixed)) {
    if (!["changes", "delta"].includes(op) || !history.length) continue
    for (const [change, reason] of damage) {
      faults++
      const route = await run(mixed, writerFor(at), { inject: on(at, call, p => change(p.reply)) })
      failedAt(route, `candidate:${labels[at]}:${stage}`)
      assert.match(route.result.error, reason)
      assert.equal(route.processes.length, at + 1)
    }
  }
  assert.equal(faults, (20 + 8) * damage.length)
})

test("an edit without effect exports nothing and leaves both heads in the file", async () => {
  const v = find("no-ops"), { cuts, late, merged } = plan(v)
  assert.equal(heads(cuts.joined).length, 2)
  assert.deepEqual([cuts.next, cuts.last], [cuts.joined, merged])
  assert.equal(heads(cuts.last).length, 2)
  const own = late.at(-1)
  for (const writer of writers) {
    const { result: r } = await run(v, writer)
    assert.deepEqual([r.left0, r.right1, r.next, r.last], [[], [], [], []])
  }
  for (const [at, stage] of [[1, "left0"], [2, "right1"], [5, "next"], [6, "last"]]) {
    const call = at === 2 ? "delta 2" : "delta 1"
    for (const wrong of [[own.bytes], [always(own.bytes)], ["00"]]) {
      const route = await run(v, writerFor(at), { inject: on(at, call, () => wrong) })
      failedAt(route, `candidate:${labels[at]}:${stage}:delta`)
    }
  }
  // Replacing a letter with itself shows the same text, but is a change. It joins
  // the heads, so a product cannot save that instead even if its replies are right.
  for (const [at, actor] of [[5, "bb"], [6, "bc"]]) {
    const inject = on(at, "save 1", p => {
      const [[key, { text }]] = Object.entries(textCut(p.history).observation.state)
      const wrong = textEdit(p.history, actor, splice(key)([0, 1, text[0]]))
      assert.deepEqual(textCut(wrong).observation.state, { [key]: { text } })
      return document(wrong)
    })
    failedAt(await run(v, writerFor(at), { inject }), `candidate:${labels[at]}:${files[savedBy.indexOf(at)]}:witness`)
  }
})

// Exports and files stay right, so only the observation can expose these faults.
const rewrite = f => p => {
  const [[key, { text }]] = Object.entries(p.reply.state)
  return { ...p.reply, state: { [key]: { text: f(text) } } }
}
const field = (name, f) => p => ({ ...p.reply, [name]: f(p.reply[name], p) })
// Show some deleted characters again, by leaving those deletions unread.
const revive = (...ids) => p => ({ ...p.reply, state: textCut(p.history.map(tx => ({ ...tx, ops: tx.ops.map(op =>
  op.action === "del" && (!ids.length || ids.includes(op.elem)) ? { ...op, action: "insert", elem: "_head", value: { str: "" } } : op) }))).observation.state })
for (const [name, id, at, call, stage, fault, reason] of [
  ["a deleted letter is shown", "mixed", 1, "inspect 1", "base", revive(), /\/state/],
  ["every letter of an emptied text is shown", "full-history", 5, "inspect 1", "joined", revive(), /\/state/],
  ["a letter deleted twice is shown", "many-deletes", 1, "inspect 1", "base", revive("3@aa"), /\/state/],
  ["an accent is composed on load", "mixed", 2, "inspect 1", "base", rewrite(s => s.normalize("NFC")), /\/state/],
  ["an astral scalar is lost on load", "column-edge", 3, "inspect 1", "right", rewrite(s => s.replace("💡", "\ufffd")), /\/state/],
  ["zero-width characters are lost on load", "exact-scalars", 1, "inspect 1", "base", rewrite(s => s.replace("\ufeff", "")), /\/state/],
  ["a NUL ends the text", "exact-scalars", 2, "inspect 1", "base", rewrite(s => s.split("\0")[0]), /\/state/],
  ["a text that was always empty is lost", "bare", 1, "inspect 1", "base", p => ({ ...p.reply, state: {}, objects: {} }), /\/(state|objects)/],
  ["an emptied text is lost", "full-history", 5, "inspect 1", "joined", p => ({ ...p.reply, state: {}, objects: {} }), /\/(state|objects)/],
  ["the text is a plain string", "mixed", 8, "inspect 1", "fresh", p => ({ ...p.reply, state: { "a/~": { str: "💡." } } }), /\/state/],
  ["the text has a new ID", "mixed", 8, "inspect 1", "fresh", field("objects", () => ({ "/a~1~0": "1@ff" })), /\/objects/],
  ["a late letter follows the last visible one instead", "tombstone-family", 6, "inspect 2", "merged", rewrite(() => "aRAcN."), /\/state/],
  ["a late letter follows its younger sibling's text", "tombstone-family", 6, "inspect 2", "merged", rewrite(() => "aAcN.R"), /\/state/],
  ["a late letter comes before what is newer", "tombstone-tail", 6, "inspect 2", "merged", rewrite(() => "aLN"), /\/state/],
  ["a late letter is lost with its anchor", "full-history", 6, "inspect 2", "merged", rewrite(() => "n"), /\/state/],
  ["a late deletion of a deleted letter takes another", "shared-crossing", 6, "inspect 2", "merged", rewrite(() => ""), /\/state/],
  ["concurrent letters are in the other order", "forward-runs", 4, "inspect 2", "joined", rewrite(() => "[catdog]"), /\/state/],
  ["concurrent edits are a conflict", "mixed", 4, "inspect 2", "joined", field("conflicts", () => ({ "/a~1~0": { "1@aa": { text: "x" }, "2@bb": { text: "L" } } })), /\/conflicts/],
  ["a head is lost on load", "no-ops", 5, "inspect 1", "joined", field("heads", x => x.slice(1)), /\/heads/],
  ["a join has lost a dependency", "mixed", 7, "inspect 1", "last", field("graph", (x, p) => ({ ...x, [p.history.at(-1).hash]: p.history.at(-1).deps.slice(1) })), /\/graph/],
  ["a change has the actor that loaded it", "mixed", 8, "inspect 1", "fresh", field("actors", (x, p) => ({ ...x, [p.history.at(-1).hash]: "ff" })), /\/actors/],
]) test(`reject an observation in which ${name}`, async () => {
  let injected = 0
  const route = await run(find(id), writerFor(at), { inject: on(at, call, p => {
    injected++
    const wrong = fault(p)
    assert.notDeepEqual(wrong, p.reply)
    return wrong
  }) })
  assert.equal(injected, 1)
  failedAt(route, `candidate:${labels[at]}:${stage}:inspect`)
  assert.match(route.result.error, reason)
  assert.equal(route.processes.length, at + 1)
})

test("a live splice must write the change that was asked for", async () => {
  const s = (...edit) => splice("t")(edit)
  for (const [id, at, key, edit, sameText] of [
    // The text reads the same, and only the change shows which letter it named.
    ["equal-delete-0", 1, "left0", s(1, 1, "x"), true],
    ["equal-delete-1", 2, "right0", s(1, 1, ""), true],
    ["shared-crossing", 2, "right0", s(1, 126, ""), true],
    ["size-257", 1, "left0", undefined, false],
    // Positions in UTF-8 or UTF-16, in graphemes, or clamped to the text.
    ["column-edge", 5, "next", s(64, 1, ""), false],
    ["column-edge", 3, "late", s(0, 0, "y"), false],
    ["mixed", 6, "last", splice("a/~")([3, 1, "💡"]), false],
    ["tombstone-tail", 7, "fresh", s(1, 0, "F"), false],
  ]) {
    const v = find(id), { stage, call } = requests(v).find(q => q.at === at && q.stage === key + ":delta"), nth = Number(call.split(" ")[1])
    let edits = 0, texts
    const wrong = edit ?? [...v.left[0].slice(0, 4), v.left[0][4].toLowerCase()]
    const route = await run(v, writerFor(at), { aim: p => {
      if (p.at !== at || ++edits !== nth) return
      texts = [p.edit, wrong].map(e => textCut(textEdit(p.history, "dd", e)).observation.state)
      return wrong
    } })
    assert.equal(JSON.stringify(texts[0]) === JSON.stringify(texts[1]), sameText)
    failedAt(route, `candidate:${labels[at]}:${stage}`)
    assert.match(route.result.error, /^difference at \$\/delta/)
    assert.equal(route.processes.length, at + 1)
  }
})

test("a resumed author must keep its actor", async () => {
  for (const [at, key] of [[3, "late"], [5, "next"], [6, "last"], [7, "fresh"]]) for (const actor of ["ff", "dd"]) {
    const route = await run(mixed, writerFor(at), { inject: on(at, "delta 1", p => [textEdit(p.before, actor, mixed[key]).at(-1).bytes]) })
    failedAt(route, `candidate:${labels[at]}:${key}:delta`)
  }
})

test("a product that refuses compressed changes or columns fails where it first gets one", async () => {
  const refusal = () => { throw Object.assign(Error("request rejected"), { status: "failed" }) }
  const changes = { inject: p => p.role === "candidate" && p.op === "apply" && p.history.some(tx => tx.bytes.length > 512) ? refusal() : undefined }
  // Only the import has one in size-257. The other product may send one later.
  failedAt(await run(find("size-257"), "candidate", changes), "candidate:prepare:apply")
  passed(await run(find("size-257"), "rust", changes))
  passed(await run(mixed, "candidate", changes))

  const isPacked = history => Object.values(sizes(history)).some(n => n >= 256)
  const columns = { inject: p => p.role === "candidate" && p.op === "load" && isPacked(p.history) ? refusal() : undefined }
  for (const [id, asWriter, asReader] of [["full-history", "late", "left"], ["column-edge", "late", "next"], ["shared-crossing", "merge", "next"]]) {
    failedAt(await run(find(id), "candidate", columns), `candidate:${asWriter}:load`)
    failedAt(await run(find(id), "rust", columns), `candidate:${asReader}:load`)
  }
})

test("spans are optional, but must describe the same unmarked text when reported", async () => {
  for (const v of every) for (const writer of writers) passed(await run(v, writer, { spans: true }))
  for (const [id, at, key, wrong] of [
    ["mixed", 8, "fresh", [{ text: "💡.", marks: { bold: { bool: true } } }]], ["mixed", 8, "fresh", [{ text: "💡" }]],
    ["full-history", 5, "joined", [{ text: "" }]], ["full-history", 5, "joined", [{ text: run252 }]],
  ]) {
    const route = await run(find(id), writerFor(at), { spans: true, inject: on(at, "inspect 1", p => ({ ...p.reply, spans: { [Object.keys(p.reply.objects)[0]]: wrong } })) })
    failedAt(route, `candidate:${labels[at]}:${key}:inspect`)
    assert.match(route.result.error, /\$\/spans/)
  }
})

test("a fault in any process is blamed on its own role", async () => {
  for (const writer of writers) for (const [at, label] of labels.entries()) {
    const { stage } = requests(mixed).find(q => q.at === at && q.op === "changes")
    const route = await run(mixed, writer, { inject: on(at, "changes 1", () => []) })
    failedAt(route, `${roleAt(at, writer)}:${label}:${stage}`)
    assert.equal(route.processes.length, at + 1)
  }
})

test("a refused request fails, a broken peer does not, and a mutation must answer null", async () => {
  for (const { at, op, call, stage } of requests(mixed)) {
    for (const [properties, status] of [[{ status: "failed" }, "failed"], [{}, "infrastructure-error"]]) {
      const route = await run(mixed, writerFor(at), { inject: on(at, call, () => { throw Object.assign(Error("request rejected " + "x".repeat(600)), properties) }) })
      failedAt(route, `candidate:${labels[at]}:${stage}`, status)
      assert.equal(route.result.error.length, 512)
      assert.equal(route.processes.length, at + 1)
    }
    if (!["inspect", "changes", "delta", "save"].includes(op)) {
      failedAt(await run(mixed, writerFor(at), { inject: on(at, call, () => []) }), `candidate:${labels[at]}:${stage}`)
    }
  }
})

const partial = all => all.map(c => all.filter(x => x !== c))
test("each process must offer the profile that was scheduled", async () => {
  const offer = (role, caps, first = 0) => ({ offers: (r, at) => r === role && at >= first ? caps : undefined })
  for (const caps of [[], core, ...partial(narrow), ...partial(core)]) {
    failedAt(await run(mixed, "candidate", offer("candidate", caps)), "candidate:prepare:hello")
    failedAt(await run(mixed, "rust", offer("candidate", caps)), "candidate:left:hello")
    // The same product can answer differently whenever it is opened again.
    for (const at of labels.keys()) failedAt(await run(mixed, writerFor(at), offer("candidate", caps, at)), `candidate:${labels[at]}:hello`)
  }
  for (const caps of [narrow, ...partial(core)]) failedAt(await run(mixed, "candidate", offer("rust", caps)), "rust:left:hello")
  for (const caps of partial(core)) passed(await run(mixed, "candidate", offer("candidate", [...caps, ...narrow])))
  passed(await run(mixed, "candidate", { profile: "core", ...offer("candidate", [...core, ...narrow]) }))
})

const hello = capabilities => JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
const answering = capabilities => ({ version: "1", command: [process.execPath, "-e",
  `process.stdin.once("data", () => console.log(${JSON.stringify(hello(capabilities))})); process.stdin.resume()`] })

test("neither text splices alone, partial core nor another document profile opts in", async () => {
  const others = ["list-counters@1", "list-counter-documents@1", "compressed-list-counter-documents@1", "root-list-documents@1"]
  for (const capabilities of [[], others, ...partial(narrow), ...partial(core)]) {
    const report = await textDocuments("control", answering(capabilities), 42)
    assert.deepEqual([report.suite, report.status, report.results], ["text-documents", "unsupported", []], report.error)
    assert.ok(!Object.hasOwn(report, "passed"))
  }
})

test("the command never passes an ineligible adapter and refuses options it does not take", () => {
  const dir = mkdtempSync(join(tmpdir(), "text-documents-"))
  try {
    const manifest = join(dir, "versions.json")
    writeFileSync(manifest, JSON.stringify({ protocol: 2, adapters: { control: answering(narrow.slice(0, 1)) } }))
    const cli = (...args) => spawnSync(process.execPath, ["runner/cli.js", "text-documents", ...args], { encoding: "utf8", cwd: new URL("..", import.meta.url) })
    const common = ["--adapter", "control", "--manifest", manifest]
    const { status, stdout } = cli(...common, "--seed", "7", "--json"), report = JSON.parse(stdout)
    assert.deepEqual([status, report.suite, report.seed, report.status, report.results], [1, "text-documents", 7, "unsupported", []])
    assert.deepEqual(report.evidence.vectors, JSON.parse(JSON.stringify(textDocumentVectors(7))))
    for (const args of [[], ["mixed", ...common], [...common, "--count", "2"], [...common, "--seed", "-1"]]) {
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
    const recorded = await run(mixed, writer, { carrier: distinct, pack: marked })
    passed(recorded)
    const live = async broken => {
      const peer = (role, caps) => {
        const own = recorded.processes.filter(p => p.role === role)
        return { version: "1", command: [process.execPath, "-e", replay,
          JSON.stringify([hello(caps), own.map(p => p.calls), own.indexOf(recorded.processes[broken])])] }
      }
      return run(mixed, writer, { peers: { candidate: peer("candidate", narrow), rust: peer("rust", core), profile: "text-documents" } })
    }
    assert.deepEqual((await live()).result, recorded.result)
    for (const at of writer === "rust" ? [0, 8] : labels.keys()) {
      const route = await live(at)
      failedAt(route, `${roleAt(at, writer)}:${labels[at]}:exit`)
      assert.equal(Object.keys(route.result.saves).length, savedBy.filter(by => by <= at).length)
    }
  }
})
