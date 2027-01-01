import assert from "node:assert/strict"
import test from "node:test"
import { chunk, documentBody } from "../runner/format.js"
import { mapDocumentRoute, mapDocuments } from "../runner/map-documents.js"
import { mapCut, mapEdit } from "../runner/map-model.js"
import { mapVectors } from "../runner/nested-maps.js"

const vectors = mapVectors(42)
const narrow = ["nested-maps@1", "nested-map-documents@1"]
const core = ["core@1", "binary@1", "changes@1", "conflicts@1"]
const peers = { candidate: "candidate", rust: "rust", profile: "map-documents" }

// Encode all assignments, even under detached parents. Deletes appear only
// through successors. This is a synthetic carrier, not adapter evidence.
function document(history, heads) {
  const actors = [...new Set(history.map(t => t.actor))].sort()
  const index = h => history.findIndex(t => t.hash === h)
  const changes = history.map(t => ({ actor: actors.indexOf(t.actor), seq: t.seq, maxOp: t.start, deps: t.deps.map(index) }))
  const ref = t => [actors.indexOf(t.actor), t.start]
  const order = (a, b) => a[1] - b[1] || a[0] - b[0]
  const id = t => `${t.start}@${t.actor}`
  const ops = history.filter(t => t.action !== "del").map(t => ({
    obj: t.object === "_root" ? null : ref(history.find(p => id(p) === t.object)),
    key: t.key, id: ref(t), action: t.action === "makeMap" ? 0 : 1,
    meta: [null, false, true].indexOf(t.value?.bool ?? null),
    links: history.filter(s => s.pred.includes(id(t))).map(ref).sort(order),
  })).sort((a, b) => order(a.obj ?? [0, 0], b.obj ?? [0, 0]) ||
    Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)) || order(a.id, b.id))
  return chunk(0, documentBody(changes, ops, { actors, heads, index: heads.map(index) })).toString("hex")
}

function schedule(v, variant) {
  const branch = (edits, actor) => edits.reduce((h, edit) => mapEdit(h, actor, edit), v.base).slice(v.base.length)
  const left = branch(v.left, "bb"), right = branch(v.right, "bb00")
  const [first, second] = variant === "forward" ? [left, right] : [right, left]
  function cut(history) {
    const { batch, observation } = mapCut(history)
    return { batch, observation, save: document(history, observation.heads) }
  }
  const all = [...v.base, ...first, ...second]
  const resumed = mapEdit(all, "bb", v.next)
  const prefix = cut(all.slice(0, v.base.length + first.length + Number(v.staged)))
  const joined = cut(all), next = cut(resumed), last = cut(mapEdit(resumed, "bb00", v.last))
  const delta = (before, after) => after.batch.slice(before.batch.length)
  const suffix = delta(prefix, joined)
  const checks = h => [["inspect", {}, h.observation], ["changes", { since: [] }, h.batch]]
  const load = (h, actor) => [["load", { data: h.save, actor }], ...checks(h)]
  const edit = (action, before, after) => [["edit", { do: [action] }],
    ["changes", { since: before.observation.heads }, delta(before, after)], ...checks(after)]
  const script = [
    [["create", { actor: "ff" }], ["apply", { data: prefix.batch }], ...checks(prefix), ["save", {}, prefix.save]],
    [...load(prefix, "ff"), ...(suffix.length ? [["apply", { data: suffix }]] : []), ...checks(joined), ["save", {}, joined.save]],
    [...load(joined, "bb"), ...edit(v.next, joined, next), ["save", {}, next.save]],
    [...load(next, "bb00"), ...edit(v.last, next, last), ["save", {}, last.save]],
    load(last, "ff"),
  ]
  const saves = { prefix: prefix.save, joined: joined.save, next: next.save, last: last.save }
  return { script, saves, next: delta(joined, next), last: delta(next, last) }
}

function simulate(script, inject = () => {}) {
  const processes = []
  let active = false
  async function session(role, visit) {
    assert.equal(active, false)
    active = true
    const i = processes.length
    processes.push(role)
    const steps = [["reset"], ...script[i]]
    await visit({ capabilities: role === "candidate" ? narrow : core, call: async request => {
      const [op, fields, reply = null] = steps.shift()
      assert.deepEqual(request, op === "reset" ? { op } : { op, doc: "a", ...fields })
      return inject(i, op, reply, request.since) ?? reply
    } })
    assert.equal(steps.length, 0)
    active = false
  }
  return { processes, session }
}

test("both delivery orders cross four document-only boundaries before and after resumed writes", async () => {
  for (const v of vectors) for (const variant of ["forward", "reverse"]) for (const writer of ["candidate", "rust"]) {
    const reader = writer === "candidate" ? "rust" : "candidate"
    const expected = schedule(v, variant)
    const { session, processes } = simulate(expected.script)
    const r = await mapDocumentRoute(peers, v, variant, writer, reader, session)
    assert.equal(r.status, "passed", `${v.id} ${variant} ${r.stage}: ${r.error}`)
    assert.deepEqual([r.id, r.order, r.writer, r.reader], [v.id, variant, writer, reader])
    assert.deepEqual(processes, [reader, writer, reader, writer, reader])
    assert.deepEqual(r.saves, expected.saves)
    assert.deepEqual(r.next, expected.next)
    assert.deepEqual(r.last, expected.last)
  }
})

for (const [name, id, process, op, fault, stage] of [
  ["prematurely joined prefix save", "shared", 0, "save", (_, saves) => saves.joined, "prefix:witness"],
  ["lost hidden map on prefix load", "late-loser", 1, "inspect", r => ({ ...r, conflicts: {} }), "prefix:inspect"],
  ["oversized joined document", "shared", 1, "save", () => "00".repeat(4097), "save"],
  ["stale joined save", "shared", 1, "save", (_, saves) => saves.prefix, "joined:witness"],
  ["lost equal contender on joined load", "equal-maps", 2, "inspect", r => ({ ...r, conflicts: {} }), "joined:inspect"],
  ["detached history omitted on joined load", "deleted", 2, "changes", r => r.slice(0, -1), "joined:changes"],
  ["invalid dependency order", "shared", 2, "changes", r => r.toReversed(), "joined:changes"],
  ["missed selective delete", "shared", 2, "delta", () => [], "next:delta"],
  ["invented change after no-op", "repeat-child", 2, "delta", () => ["00"], "next:delta"],
  ["stale next save", "shared", 2, "save", (_, saves) => saves.joined, "next:witness"],
  ["wrong object on next load", "replaced", 3, "inspect", r => ({ ...r, objects: { "/a~1~0": "1@aa" } }), "next:inspect"],
  ["missing return change", "shared", 3, "delta", () => [], "last:delta"],
  ["stale last save", "shared", 3, "save", (_, saves) => saves.next, "last:witness"],
  ["changed bytes on return", "shared", 4, "changes", r => [...r.slice(0, -1), r.at(-1) + "00"], "last:changes"],
  ["lost final state", "shared", 4, "inspect", r => ({ ...r, state: {} }), "last:inspect"],
]) test(`reject ${name}`, async () => {
  const v = vectors.find(v => v.id === id)
  const { script, saves } = schedule(v, "forward")
  const { session } = simulate(script, (i, request, reply, since) => {
    if (i === process && (since?.length ? "delta" : request) === op) return fault(reply, saves)
  })
  const r = await mapDocumentRoute(peers, v, "forward", "candidate", "rust", session)
  assert.equal(r.status, "failed", r.error)
  assert.ok(r.stage.endsWith(stage), r.stage)
})

test("neither change-only maps nor partial document profiles opt in", async () => {
  for (const capabilities of [[narrow[0]], [narrow[1]], ...core.map(c => core.filter(x => x !== c))]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const report = await mapDocuments("control", { version: "1", command }, 42)
    assert.equal(report.status, "unsupported")
    assert.deepEqual(report.results, [])
  }
})
