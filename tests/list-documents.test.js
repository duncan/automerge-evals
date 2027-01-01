import assert from "node:assert/strict"
import test from "node:test"
import { chunk, documentBody } from "../runner/format.js"
import { listDocumentRoute, listDocuments, listDocumentVectors } from "../runner/list-documents.js"
import { listCut, listEdit, listVectors } from "../runner/list-model.js"

const vectors = listDocumentVectors(42)
const narrow = ["root-list-null-bool@1", "root-list-documents@1"]
const core = ["core@1", "list@1", "binary@1", "changes@1", "conflicts@1"]
const peers = { candidate: "candidate", rust: "rust", profile: "list-documents" }
const pointer = "/a~1~0"
const visible = observation => Object.values(observation.state)[0].list.map(x => x.bool ?? null)

// Walk the insertion tree, rather than the model's visible slots, so deleted
// items keep their rows. Deletes appear only through successors. This is a
// synthetic carrier, not adapter evidence.
function document(history) {
  const { heads } = listCut(history).observation
  const actors = [...new Set(history.map(t => t.actor))].sort()
  const index = h => history.findIndex(t => t.hash === h)
  const id = t => `${t.start}@${t.actor}`
  const ref = t => [actors.indexOf(t.actor), t.start]
  const named = elem => elem === "_head" ? [null, 0] : ref(history.find(t => id(t) === elem))
  const order = (a, b) => a.start - b.start || actors.indexOf(a.actor) - actors.indexOf(b.actor)
  const at = (elem, action) => history.filter(t => t.elem === elem && t.action === action).sort(order)
  const subtree = elem => at(elem, "insert").reverse().flatMap(t => [t, ...at(id(t), "put"), ...subtree(id(t))])
  const list = history.find(t => t.action === "makeList")
  const ops = [list, ...subtree("_head")].map(t => ({
    ...(t === list ? { key: t.key } : { obj: ref(list), elem: named(t.elem) }),
    id: ref(t), action: t === list ? 2 : 1, insert: t.action === "insert",
    meta: [null, false, true].indexOf(t.value?.bool ?? null),
    links: history.filter(s => s.pred.includes(id(t))).sort(order).map(ref),
  }))
  const changes = history.map(t => ({ actor: actors.indexOf(t.actor), seq: t.seq, maxOp: t.start, deps: t.deps.map(index) }))
  return chunk(0, documentBody(changes, ops, { actors, heads, index: heads.map(index) })).toString("hex")
}

// Only the newest file crosses a process boundary. Branches are available as
// scheduled changes, but later edits exist only in the file that holds them.
function harness(v, inject = () => {}) {
  const branch = (actor, edits) => edits.reduce((h, e) => listEdit(h, actor, e), v.base).slice(v.base.length)
  const left = branch("bb", v.left), right = branch(v.rightActor, v.right)
  const inbox = new Map([...v.base, ...left, ...right].map(t => [t.bytes, t]))
  const processes = [], files = []
  let active = false, carried
  async function session(role, visit) {
    assert.equal(active, false)
    active = true
    const process = { role, trace: [], reads: [] }, counts = {}
    processes.push(process)
    let history, before, actor
    await visit({ capabilities: role === "candidate" ? narrow : core, call: async ({ op, doc, ...fields }) => {
      assert.equal(doc, op === "reset" ? undefined : "a")
      let reply = null
      if (op === "create" || op === "load") {
        assert.equal(history, undefined)
        actor = fields.actor
        if (op === "load") {
          assert.equal(fields.data, files.at(-1))
          delete fields.data
        }
        history = op === "load" ? carried : []
      } else if (op === "apply") {
        history = [...history, ...fields.data.map(bytes => inbox.get(bytes))]
      } else if (op === "edit") {
        before = history
        for (const e of fields.do) history = listEdit(history, actor, e)
      } else if (op === "inspect") {
        reply = listCut(history).observation
        process.reads.push(reply)
      } else if (op === "changes") {
        if (fields.since.length) {
          assert.deepEqual(fields.since, listCut(before).observation.heads)
          op = "delta"
          delete fields.since
          reply = process.delta = history.slice(before.length).map(t => t.bytes)
        } else reply = history.map(t => t.bytes)
      } else if (op === "save") {
        carried = history
        files.push(reply = document(history))
      } else assert.equal(op, "reset")
      process.trace.push([op, fields])
      counts[op] = (counts[op] ?? 0) + 1
      return inject(processes.length - 1, `${op} ${counts[op]}`, reply) ?? reply
    } })
    active = false
  }
  return { left, right, processes, files, session }
}

const check = [["inspect", {}], ["changes", { since: [] }]]
const apply = txs => [["apply", { data: txs.map(t => t.bytes) }], ...check]
const load = actor => [["load", { actor }], ...check]
const resume = (actor, edit) => [...load(actor), ["edit", { do: [edit] }], ["delta", {}], ...check, ["save", {}]]

test("five files carry both branch orders through three resumed authors and a final reader", async () => {
  for (const v of vectors) for (const order of ["forward", "reverse"]) for (const writer of ["candidate", "rust"]) {
    const reader = writer === "candidate" ? "rust" : "candidate"
    const { left, right, processes, files, session } = harness(v)
    const r = await listDocumentRoute(peers, v, order, writer, reader, session)
    assert.equal(r.status, "passed", `${v.id} ${order} ${r.stage}: ${r.error}`)
    assert.deepEqual([r.id, r.order, r.writer, r.reader], [v.id, order, writer, reader])
    assert.deepEqual(processes.map(p => p.role), [reader, writer, reader, writer, reader, writer])
    const [first, second] = order === "forward" ? [left, right] : [right, left]
    assert.deepEqual(processes.map(p => p.trace), [
      [["create", { actor: "ff" }], ...apply([...v.base, ...first]), ["save", {}]],
      [...load("ff"), ...(second.length ? second.flatMap(t => apply([t])) : check), ["save", {}]],
      resume("bb", v.next), resume(v.rightActor, v.last), resume("bc", v.fresh), load("ff"),
    ].map(steps => [["reset", {}], ...steps]))
    assert.deepEqual(r.saves, Object.fromEntries(["prefix", "joined", "next", "last", "fresh"].map((key, i) => [key, files[i]])))
    assert.deepEqual([r.next, r.last, r.fresh], processes.slice(2, 5).map(p => p.delta))
  }
})

test("document vectors test empty lists and numeric row ordering", async () => {
  assert.equal(vectors.length, 13)
  assert.deepEqual(vectors.slice(0, 10), listVectors(42))
  const joined = [false, false, true, null], last = [true, false, true, null], end = [true, false, false, true, null]
  for (const [id, order, states, sizes] of [
    ["numeric-order", "forward", [[true, false], joined, joined, last, end, end], [1, 1, 1]],
    ["numeric-order", "reverse", [[false, true, null], joined, joined, last, end, end], [1, 1, 1]],
    ["empty-again", "forward", [[], [false], [false], [], [null], [null]], [0, 1, 1]],
    ["empty-again", "reverse", [[false], [false], [false], [], [null], [null]], [0, 1, 1]],
    ["bare-list", "forward", [[], [false], [], [null], [true], [true]], [1, 1, 1]],
    ["bare-list", "reverse", [[false], [false], [], [null], [true], [true]], [1, 1, 1]],
  ]) {
    const { processes, session } = harness(vectors.find(v => v.id === id))
    await listDocumentRoute(peers, vectors.find(v => v.id === id), order, "candidate", "rust", session)
    assert.deepEqual(processes.map(p => visible(p.reads.at(-1))), states)
    assert.deepEqual(processes.slice(2, 5).map(p => p.delta.length), sizes)
  }
})

const shown = (key, ...values) => r => ({ ...r, state: { [key]: { list: values.map(bool => bool === null ? { null: null } : { bool }) } } })
const noConflict = r => ({ ...r, conflicts: {} })
const stale = (_, files) => files.at(-2)
for (const [name, id, order, process, op, fault, stage] of [
  ["branch omitted from the prefix save", "put-delete", "forward", 0, "save 1", (_, files, v) => document(v.base), "prefix:witness"],
  ["empty list lost on prefix load", "bare-list", "forward", 1, "inspect 1", r => ({ ...r, state: {}, objects: {} }), "prefix:inspect"],
  // The third delivery then restores a slot before both inserted items.
  ["swapped items before the last delivery", "late-tombstones", "forward", 1, "inspect 3", shown("a/~", null, false, true), "delivery-1:inspect"],
  ["delivery hidden until the branch is complete", "late-tombstones", "forward", 1, "changes 2", r => r.slice(0, -1), "delivery-0:changes"],
  ["unstable read with no branch left to deliver", "bare-list", "reverse", 1, "inspect 2", shown("a/~"), "joined:inspect"],
  ["oversized joined document", "put-delete", "forward", 1, "save 1", () => "00".repeat(4097), "joined:save"],
  // The stale file shows the same items but has only one of two equal puts.
  ["visually identical stale join", "equal-puts", "forward", 1, "save 1", stale, "joined:witness"],
  ["lost equal contender on joined load", "equal-puts", "forward", 2, "inspect 1", noConflict, "joined:inspect"],
  ["conflict counted past a deleted slot", "shifted-replace", "reverse", 2, "inspect 1",
    r => ({ ...r, conflicts: { [pointer + "/1"]: r.conflicts[pointer + "/0"] } }), "joined:inspect"],
  ["byte-order mark dropped from the key", "seeded-42", "forward", 2, "inspect 1",
    r => ({ ...r, state: Object.fromEntries(Object.entries(r.state).map(([k, x]) => [k.slice(1), x])) }), "joined:inspect"],
  ["dependencies after their dependents", "dead-sibling", "forward", 2, "changes 1", r => r.toReversed(), "joined:changes"],
  ["change invented by a redundant put", "empty-again", "forward", 2, "delta 1", () => ["00"], "next:delta"],
  ["missed delete of both equal puts", "equal-puts", "forward", 2, "delta 1", () => [], "next:delta"],
  ["stale next save", "counter-first", "reverse", 2, "save 1", stale, "next:witness"],
  ["deleted item revived on next load", "bare-list", "forward", 3, "inspect 1", shown("a/~", false), "next:inspect"],
  ["edit authored without the joined history", "late-tombstones", "forward", 3, "delta 1", (_, files, v) =>
    [listEdit(v.base, v.rightActor, v.last).at(-1).bytes], "last:delta"],
  ["stale last save", "different-puts", "forward", 3, "save 1", stale, "last:witness"],
  ["wrong list on last load", "empty-again", "forward", 4, "inspect 1", r => ({ ...r, objects: { [pointer]: "1@bb" } }), "last:inspect"],
  ["missing edit by the new author", "both-delete", "forward", 4, "delta 1", () => [], "fresh:delta"],
  ["stale fresh save", "empty-middle", "reverse", 4, "save 1", stale, "fresh:witness"],
  ["changed bytes on the final load", "put-delete", "forward", 5, "changes 1", r => [...r.slice(0, -1), r.at(-1) + "00"], "fresh:changes"],
  ["emptied list on the final load", "empty-again", "reverse", 5, "inspect 1", shown("a/~"), "fresh:inspect"],
]) test(`reject ${name}`, async () => {
  const v = vectors.find(v => v.id === id)
  let injected = 0
  const { processes, files, session } = harness(v, (i, call, reply) => {
    if (i !== process || call !== op) return
    const wrong = fault(reply, files, v)
    assert.notDeepEqual(wrong, reply)
    injected++
    return wrong
  })
  const r = await listDocumentRoute(peers, v, order, "candidate", "rust", session)
  assert.equal(injected, 1)
  assert.equal(r.status, "failed", r.error)
  assert.ok(r.stage.endsWith(stage), r.stage)
  assert.equal(processes.length, process + 1)
})

test("neither list changes alone nor a partial document profile opts in", async () => {
  for (const capabilities of [...[narrow, core].flatMap(all => all.map(c => all.filter(x => x !== c))), ["nested-map-documents@1", narrow[0]]]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const report = await listDocuments("control", { version: "1", command }, 42)
    assert.equal(report.status, "unsupported")
    assert.deepEqual(report.results, [])
  }
})
