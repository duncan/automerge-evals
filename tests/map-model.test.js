import assert from "node:assert/strict"
import test from "node:test"
import { mapCut, mapEdit } from "../runner/map-model.js"

const m = { map: {} }, n = { null: null }, t = { bool: true }, f = { bool: false }
const put = (history, actor, value, ...path) => mapEdit(history, actor, ["put", path, value])
const del = (history, actor, ...path) => mapEdit(history, actor, ["del", path])
const observe = history => mapCut(history).observation

test("exact change bytes: create, foreign child put, third actor deletes", () => {
  const base = put([], "bb", m, "m")
  const child = put(base, "aa", t, "m", "x")
  const end = del(child, "cc", "m", "x")
  // Synthetic example cross-checked with Rust 0.13.0. The delete refers to
  // the map at actor index 2 and the predecessor at actor index 1.
  const a = "04ee313fe6909e1e05faaf3c10f7928ac97c012c5f6306f3a38694e7c5c8124a"
  const b = "ef9c509c4490d87f764c1831767d27cf6b2fd69377785fa8624224ac7981f6df"
  const c = "93163eec05c6d55f08fc361a137fa10945cabac5a2aa8a2eb48977da3c89af3f"
  assert.deepEqual(mapCut(end), {
    batch: [
      "856f4a8304ee313f011d0001bb010100000005150334014202560270027f016d017f007f007f00",
      `856f4a83ef9c509c014701${a}01aa010200000101bb0701020202150334014202560270027f017f017f0178017f017f027f00`,
      `856f4a8393163eec015101${b}01cc010300000201aa01bb090102020215033401420256027002710273027f027f017f0178017f037f007f017f017f02`,
    ],
    observation: {
      state: { m }, objects: { "/m": "1@bb" }, conflicts: {}, heads: [c],
      graph: { [a]: [], [b]: [a], [c]: [b] }, actors: { [a]: "bb", [b]: "aa", [c]: "cc" },
    },
  })
})

test("materialize losing maps but expose child conflicts only on winning paths", () => {
  const path = ["a/~", "b~/"]
  function branch(actor, value) {
    const base = put([], actor, m, path[0])
    return [...put(base, actor, n, ...path), ...put(base, actor + "00", value, ...path).slice(1)]
  }
  const left = branch("01", f), right = branch("02", t)
  const joined = [...right, ...left]
  const view = observe(joined)
  assert.deepEqual(view, observe([...left, ...right]))
  assert.deepEqual(view.objects, { "/a~1~0": "1@02" })
  assert.deepEqual(view.state, { "a/~": { map: { "b~/": t } } })
  assert.deepEqual(view.conflicts, {
    "/a~1~0": { "1@01": { map: { "b~/": f } }, "1@02": { map: { "b~/": t } } },
    "/a~1~0/b~0~1": { "2@02": n, "2@0200": t },
  })
  const written = put(joined, "01", n, ...path)
  assert.equal(written.at(-1).object, "1@02")
  assert.deepEqual(written.at(-1).pred, ["2@02", "2@0200"])
  assert.deepEqual(observe(written).conflicts, {
    "/a~1~0": { "1@01": { map: { "b~/": f } }, "1@02": { map: { "b~/": n } } },
  })
})

test("a fresh map at the same path never inherits detached writes", () => {
  const base = put([], "aa", m, "x")
  const late = put(base, "bb", t, "x", "x").at(-1)
  const replacement = put(base, "aa", m, "x")
  const joined = [...replacement, late]
  assert.deepEqual(observe(joined).objects, { "/x": "2@aa" })
  assert.deepEqual(observe(joined).state, { x: m })
  const end = put(joined, "bb", f, "x", "x")
  assert.equal(end.at(-1).object, "2@aa")
  assert.deepEqual(end.at(-1).pred, [])
  assert.deepEqual(observe(end).state, { x: { map: { x: f } } })
  assert.deepEqual(observe([...del(base, "aa", "x"), late]).state, {})
})

test("repeat scalar keeps winner across equal child assignments or a losing map", () => {
  const base = put([], "aa", m, "x")
  const first = put(base, "bb", n, "x", "y")
  const noop = put(first, "bb", n, "x", "y")
  assert.notEqual(noop, first)
  assert.deepEqual(noop, first)
  const joined = [...noop, put(base, "cc", n, "x", "y").at(-1)]
  const selected = put(joined, "bb", n, "x", "y")
  const tx = selected.at(-1)
  assert.equal(tx.seq, 2)
  assert.equal(tx.start, 3)
  assert.equal(tx.action, "del")
  assert.deepEqual(tx.deps, observe(joined).heads)
  assert.deepEqual(tx.pred, ["2@bb"])
  assert.deepEqual(del(selected, "bb", "x", "y").at(-1).pred, ["2@cc"])

  const mixed = [...first, ...put([], "cc", n, "x")]
  assert.deepEqual(observe(mixed).objects, {})
  assert.deepEqual(observe(mixed).conflicts, { "/x": { "1@aa": { map: { y: n } }, "1@cc": n } })
  assert.deepEqual(put(mixed, "cc", n, "x").at(-1).pred, ["1@aa"])
  assert.throws(() => put(mixed, "aa", t, "x", "y"), /visible map/)
  const mapWins = [...base, ...put([], "00", n, "x")]
  assert.deepEqual(put(mapWins, "aa", n, "x").at(-1).pred, ["1@00", "1@aa"])
})

test("exact child keys and profile boundaries", () => {
  const base = put([], "aa", m, "m")
  const first = put(base, "aa", f, "m", "é")
  const next = put(first, "aa", t, "m", "e\u0301")
  assert.deepEqual(observe(next).state, { m: { map: { é: f, "e\u0301": t } } })
  assert.throws(() => put(base, "aa", m, "m", "m"))
  assert.throws(() => put(base, "aa", { map: { x: n } }, "m"))
  assert.throws(() => put(base, "aa", n, "m", "k", "leaf"))
  assert.throws(() => put(base, "aa", n, "unknown", "k"))
  assert.throws(() => del(base, "aa", "m", "missing"))
  assert.throws(() => observe([...first].reverse()))
})
