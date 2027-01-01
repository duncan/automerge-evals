import assert from "node:assert/strict"
import test from "node:test"
import { mapCut, mapEdit } from "../runner/map-model.js"
import { mapRoute, mapVectors, nestedMaps } from "../runner/nested-maps.js"

const core = ["core@1", "changes@1", "conflicts@1"]
const peers = { candidate: "candidate", rust: "rust", profile: "maps" }
const vectors = mapVectors(42)

// Only actual exported changes (or generated base changes) can be delivered.
function harness(v, inject = () => {}) {
  const available = new Map(v.base.map(tx => [tx.bytes, tx]))
  const processes = []
  async function session(role, visit) {
    let actor, history = []
    await visit({ capabilities: role === "candidate" ? ["nested-maps@1"] : core, call: async request => {
      const { op, data, since } = request
      if (op === "create") {
        assert.equal(actor, undefined)
        actor = request.actor
        processes.push({ role, actor, edits: [] })
      }
      if (op === "apply") for (const bytes of data) {
        assert.ok(available.has(bytes))
        history.push(available.get(bytes))
      }
      if (op === "edit") {
        assert.equal(request.do.length, 1)
        const edit = request.do[0]
        processes.find(p => p.actor === actor).edits.push(edit)
        history = mapEdit(history, actor, edit)
      }
      let reply = null
      if (op === "inspect") reply = mapCut(history).observation
      if (op === "changes") {
        const omit = new Set(since)
        for (const tx of history.toReversed()) if (omit.has(tx.hash)) for (const dep of tx.deps) omit.add(dep)
        reply = history.filter(tx => !omit.has(tx.hash)).map(tx => {
          available.set(tx.bytes, tx)
          return tx.bytes
        })
      }
      return inject({ role, op, reply, since }) ?? reply
    } })
  }
  return { processes, session }
}

test("both roles author live branches and resume after the join, including zero-change edits", async () => {
  assert.equal(vectors.length, 17)
  for (const v of vectors) for (const [a, b] of [["candidate", "rust"], ["rust", "candidate"]]) {
    const { processes, session } = harness(v)
    const r = await mapRoute(peers, v, "fork", a, b, session)
    assert.equal(r.status, "passed", `${v.id} ${r.stage}: ${r.error}`)
    assert.deepEqual(processes, [{ role: a, actor: "bb", edits: [...v.left, v.next] },
      { role: b, actor: "bb00", edits: [...v.right, v.last] }])
    if (v.id === "repeat-child") {
      assert.deepEqual(r.left, [])
      assert.deepEqual(r.next, [])
    }
  }
})

for (const [name, id, inject] of [
  ["lost late overwrite on losing map", "late-loser", ({ op, reply, role }) => {
    if (op !== "inspect" || role !== "rust") return
    const loser = reply.conflicts["/a~1~0"]?.["1@bb"]
    if (loser?.map["b~/"]?.bool === true && reply.heads.length === 2) {
      const changed = structuredClone(reply)
      changed.conflicts["/a~1~0"]["1@bb"].map["b~/"].bool = false
      return changed
    }
  }],
  ["cleared child after winner deleted", "revealed", ({ op, reply }) =>
    op === "inspect" && reply.heads.length === 2 && reply.objects["/a~1~0"] === "1@bb"
      ? { ...reply, state: { "a/~": { map: {} } } } : undefined],
  ["wrong child winner in hidden map", "hidden-conflict", ({ op, reply }) => {
    if (op !== "inspect") return
    const changed = structuredClone(reply)
    changed.conflicts["/a~1~0"]["1@aa"].map["b~/"].bool = false
    return changed
  }],
  ["old object ID", "replaced", ({ op, reply }) => op === "inspect" && reply.objects["/a~1~0"] === "3@bb"
    ? { ...reply, objects: { "/a~1~0": "1@aa" } } : undefined],
  ["missing losing map", "equal-maps", ({ op, reply }) => op === "inspect" && Object.keys(reply.conflicts).length
    ? { ...reply, conflicts: {} } : undefined],
  ["hidden child pointer", "both-levels", ({ op, reply }) => op === "inspect" && Object.keys(reply.conflicts).length === 2
    ? { ...reply, conflicts: { "/a~1~0": reply.conflicts["/a~1~0"] } } : undefined],
  ["resurrected child", "deleted", ({ op, reply }) => op === "inspect" && reply.heads.length === 2
    ? { ...reply, state: { "a/~": { map: {} } } } : undefined],
  ["missing post-join change", "shared", ({ since }) => since?.length === 2 ? [] : undefined],
  ["lost detached history", "recreated", ({ since, reply }) => since?.length === 0 && reply.length === 5 ? reply.slice(1) : undefined],
]) test(`reject ${name}`, async () => {
  const v = vectors.find(x => x.id === id)
  const result = await mapRoute(peers, v, "fork", "candidate", "rust", harness(v, inject).session)
  assert.equal(result.status, "failed", result.error)
})

test("root-only profiles cannot opt in to map identity checks", async () => {
  for (const capabilities of [["register-histories@1", "register-root-bool@1"], core.slice(0, 2)]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const report = await nestedMaps("control", { command, version: "1" }, 42)
    assert.equal(report.status, "unsupported")
    assert.deepEqual(report.results, [])
  }
})

test("staged receivers actually observe the hidden map between changes", async () => {
  for (const id of ["late-loser", "revealed"]) {
    const v = vectors.find(v => v.id === id)
    const seen = []
    const receiver = id === "late-loser" ? "rust" : "candidate"
    const { session } = harness(v, ({ op, role, reply }) => {
      if (op !== "inspect" || role !== receiver || reply.heads.length !== 2) return
      const loser = reply.conflicts["/a~1~0"]?.["1@bb"]
      seen.push([reply.objects["/a~1~0"], loser?.map["b~/"]?.bool])
    })
    const result = await mapRoute(peers, v, "fork", "candidate", "rust", session)
    assert.equal(result.status, "passed")
    assert.deepEqual(seen, id === "late-loser"
      ? [["1@bb00", undefined], ["1@bb00", false], ["1@bb00", true]]
      : [["1@bb00", false], ["1@bb", undefined]])
  }
})
