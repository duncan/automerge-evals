import assert from "node:assert/strict"
import test from "node:test"
import { listCounterCut, listCounterEdit } from "../runner/list-counter-model.js"
import { listCut, listEdit, listVectors } from "../runner/list-model.js"

const n = { null: null }, t = { bool: true }, f = { bool: false }
const int = i => ({ int: String(i) }), counter = i => ({ counter: String(i) })
const create = ["put", ["l"], { list: [] }]
const ins = (i, v, key = "l") => ["insert", [key, i], v]
const put = (i, v, key = "l") => ["put", [key, i], v]
const inc = (i, delta, key = "l") => ["inc", [key, i], String(delta)]
const del = (i, key = "l") => ["del", [key, i]]
const author = (history, actor, ...edits) => edits.reduce((h, edit) => listCounterEdit(h, actor, edit), history)
const observe = history => listCounterCut(history).observation
const items = history => observe(history).state.l.list
const id = tx => `${tx.start}@${tx.actor}`
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
const last = history => {
  const { action, elem, pred } = history.at(-1)
  return [action, elem, ...pred]
}

// Every way to interleave independent branches, each kept in its own order.
function interleave(branches) {
  const open = branches.filter(b => b.length)
  if (!open.length) return [[]]
  return open.flatMap(b => interleave(open.map(o => o === b ? o.slice(1) : o)).map(rest => [b[0], ...rest]))
}

// A second reading of the same history, without order: visit the tree of slots
// by descending ID, let successors decide which assignments of each remain, and
// sum the increments that name a remaining counter.
function reread(history) {
  const order = (a, b) => b.start - a.start || Buffer.compare(Buffer.from(b.actor, "hex"), Buffer.from(a.actor, "hex"))
  const current = tx => {
    const successors = history.filter(s => s.pred.includes(id(tx)))
    if (!tx.value.counter) return successors.length ? [] : [[id(tx), tx.value]]
    if (successors.some(s => s.action !== "inc")) return []
    return [[id(tx), counter(successors.reduce((sum, s) => sum + BigInt(s.delta), BigInt(tx.value.counter)))]]
  }
  const visit = elem => history.filter(tx => tx.action === "insert" && tx.elem === elem).sort(order).flatMap(slot => [
    history.filter(tx => tx === slot || (tx.action === "put" && tx.elem === id(slot))).sort(order).flatMap(current),
    ...visit(id(slot)),
  ])
  const slots = visit("_head").filter(slot => slot.length)
  return {
    list: slots.map(([[, value]]) => value),
    conflicts: Object.fromEntries(slots.flatMap((slot, i) => slot.length > 1 ? [["/l/" + i, Object.fromEntries(slot)]] : [])),
  }
}

// The bytes and hashes pinned below were synthetic edits also authored by the
// public API of Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f) and,
// except where a test says otherwise, of JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381).
test("exact change bytes: increments name the item's insertion and its counter", () => {
  const history = author([], "aa", create, ins(0, counter(10)), inc(0, 5), inc(0, 0), put(0, counter(10)),
    inc(0, -65), put(0, int(-65)), ins(1, int(64)), put(1, counter(2147483647)), del(0))
  assert.deepEqual(history.slice(1).map(tx => tx.bytes), [
    "856f4a831c1b0dee014801dc5c322838b8325b193483daa96162027db02af4062c9667ab1797d73a37af9f01aa020200000008010202021302340242025602570170027f007f017f0000017f017f180a7f00",
    "856f4a836ee211080153011c1b0dee225225c4996b102704df76508c7f59da8bf678ec630221a3e8e560a001aa03030000000b010202021102130234014202560257017002710273027f007f017f007f02017f057f14057f017f007f02",
    "856f4a83e688bbcf0153016ee211086117d0446de48fd02967fd693807a356cd8b1b54d269ba63bcdae6d801aa04040000000b010202021102130234014202560257017002710273027f007f017f007f02017f057f14007f017f007f02",
    "856f4a83ecdbc847015301e688bbcf49cbf2f728f64ab5453974512d1e4a4d86671dff170cbf084261f53c01aa05050000000b010202021102130234014202560257017002710273027f007f017f007f02017f017f180a7f017f007f02",
    "856f4a8395ea4ac7015401ecdbc8474b5789b809fc5889ee099b0d4dd3273eb45596af8cadc094a96b2b1601aa06060000000b010202021102130234014202560257027002710273027f007f017f007f02017f057f24bf7f7f017f007f05",
    "856f4a834e011b9301540195ea4ac7bb0e01f6f05a8a6a6ad57aca2b4886145aba25a1c45a4ef6bc5be43b01aa07070000000b010202021102130234014202560257027002710273027f007f017f007f02017f017f24bf7f7f017f007f05",
    "856f4a83d1fee505014d014e011b93251b96661af1395eff29935c06d20d8b0eb6fec95ceefcba596a97d301aa0808000000090102020211021302340242025602570270027f007f017f007f0200017f017f24c0007f00",
    "856f4a831100d48d015701d1fee505137ee5441626f03a0ee3e0837a5247ed8eeaec1e06e8f8b41287352a01aa09090000000b010202021102130234014202560257057002710273027f007f017f007f08017f017f58ffffffff077f017f007f08",
    "856f4a836bef225e0150011100d48d3db2f3daa9a1dcba26f061718bbe45125b6ec465ec2e313a1e5b807e01aa0a0a0000000a01020202110213023401420256027002710273027f007f017f007f02017f037f007f017f007f07",
  ])
  assert.deepEqual(history.slice(1).map(tx => [tx.action, tx.elem, ...tx.pred]), [
    ["insert", "_head"], ["inc", "2@aa", "2@aa"], ["inc", "2@aa", "2@aa"], ["put", "2@aa", "2@aa"],
    ["inc", "2@aa", "5@aa"], ["put", "2@aa", "5@aa"], ["insert", "2@aa"], ["put", "8@aa", "8@aa"], ["del", "2@aa", "7@aa"],
  ])
  const [a, b, c] = history
  const { deps, hash, bytes, ...fields } = c
  assert.deepEqual(fields, {
    actor: "aa", seq: 3, start: 3, action: "inc", object: "1@aa", elem: "2@aa", delta: "5", pred: ["2@aa"],
  })
  assert.deepEqual(deps, [b.hash])
  assert.deepEqual(listCounterCut([a, b, c]), {
    batch: [a.bytes, b.bytes, c.bytes],
    observation: {
      state: { l: { list: [counter(15)] } }, objects: { "/l": "1@aa" }, conflicts: {}, heads: [hash],
      graph: { [a.hash]: [], [b.hash]: [a.hash], [hash]: [b.hash] },
      actors: { [a.hash]: "aa", [b.hash]: "aa", [hash]: "aa" },
    },
  })
  assert.deepEqual(items(history.slice(0, 2)), [counter(10)]) // a cut never changes an earlier one
})

test("a repeat put compares the type and the current total", () => {
  const ten = author([], "aa", create, ins(0, counter(10))), fifteen = author(ten, "bb", inc(0, 5))
  const whole = author([], "aa", create, ins(0, int(10)))
  for (const [history, value] of [[ten, counter(10)], [fifteen, counter(15)], [whole, int(10)]]) {
    const same = author(history, "bb", put(0, value))
    assert.notEqual(same, history)
    assert.deepEqual(same, history)
  }
  for (const [history, value] of [
    [fifteen, counter(10)], [fifteen, int(15)], [ten, int(10)], [ten, n], [ten, f], [whole, counter(10)], [whole, int(11)],
  ]) {
    const next = author(history, "bb", put(0, value))
    assert.deepEqual(last(next), ["put", "2@aa", "2@aa"])
    assert.deepEqual(items(next), [value])
  }
})

// Rust 0.13.0 accepts all of these edits. JavaScript 3.6.0 cannot increment
// the counters here, because a Boolean wins.
test("an increment reaches every counter at one item and removes other values", () => {
  const base = author([], "aa", create, ins(0, t), ins(1, n), ins(2, counter(1)))
  const mixed = join(author(base, "bb", put(1, counter(0))), author(base, "bb00", put(1, counter(10))),
    author(base, "0100", put(1, int(20))), author(base, "cc", put(1, t)), author(base, "dd", del(0)))
  // Deleting the first item leaves the conflict at index zero.
  assert.deepEqual(items(mixed), [t, counter(1)])
  assert.deepEqual(observe(mixed).conflicts, {
    "/l/0": { "5@0100": int(20), "5@bb": counter(0), "5@bb00": counter(10), "5@cc": t },
  })
  for (const delta of [5, 0, -64]) {
    const after = author(mixed, "aa", inc(0, delta))
    assert.deepEqual(last(after), ["inc", "3@aa", "5@0100", "5@bb", "5@bb00", "5@cc"])
    assert.deepEqual(items(after), [counter(10 + delta), counter(1)])
    assert.deepEqual(observe(after).conflicts, { "/l/0": { "5@bb": counter(delta), "5@bb00": counter(10 + delta) } })
    assert.deepEqual(last(author(after, "0100", inc(0, 1))), ["inc", "3@aa", "5@bb", "5@bb00"])
    // Repeating the winner's total keeps its ID. Repeating the loser's replaces both.
    assert.deepEqual(last(author(after, "cc", put(0, counter(10 + delta)))), ["del", "3@aa", "5@bb"])
    assert.deepEqual(last(author(after, "cc", put(0, counter(delta)))), ["put", "3@aa", "5@bb", "5@bb00"])
    assert.deepEqual(last(author(after, "cc", del(0))), ["del", "3@aa", "5@bb", "5@bb00"])
  }
  assert.deepEqual(["aa", "bb"].map(actor => author(mixed, actor, inc(0, 5)).at(-1).hash), [
    "135fc48803ed9e032e55f63ea7a0731a5b69cd2a43c3613208ab1813dc77b672",
    "5193486d65b554f4c96394eb844c65f7b97d5093c150f346b2e20a50e2566bd8",
  ])
})

test("neither an increment nor a put moves an item or the gap beside it", () => {
  const base = author([], "aa", create, ins(0, counter(1)))
  const joined = join(author(base, "bb", ins(1, counter(3))), author(base, "bb00", ins(1, counter(3))))
  assert.deepEqual(items(joined), [counter(1), counter(3), counter(3)])
  // Equal values conceal which sibling is first until an increment names it.
  const raised = author(joined, "bb", inc(1, 4), inc(0, 1), inc(2, -4))
  assert.deepEqual(raised.slice(-3).map(tx => [tx.elem, ...tx.pred]), [["3@bb00", "3@bb00"], ["2@aa", "2@aa"], ["3@bb", "3@bb"]])
  assert.deepEqual(items(raised), [counter(2), counter(7), counter(-1)])
  const after = author(raised, "cc", ins(2, int(7)), put(1, counter(9)), ins(2, t), del(1))
  assert.deepEqual(after.slice(-4).map(tx => [tx.elem, ...tx.pred]), [["3@bb00"], ["3@bb00", "3@bb00"], ["3@bb00"], ["3@bb00", "8@cc"]])
  assert.deepEqual(items(after), [counter(2), t, int(7), counter(-1)])
  assert.equal(after.at(-1).hash, "13d792f5ca0209d17ea941960c6039c7a33bd42c2e64d8d8587b992f1133bcda")
})

test("concurrent edits change only the assignments they name, in every order", () => {
  const base = author([], "aa", create, ins(0, counter(7)), ins(1, n))
  for (const [edits, list, conflicts, orders] of [
    [[[inc(0, 10)], [inc(0, -6)], [inc(0, 2)]], [counter(13), n], {}, 6],
    // A deleted counter does not come back, and its neighbor takes no increment.
    [[[inc(0, 10), inc(0, 1)], [del(0)]], [n], {}, 3],
    [[[inc(0, 10), inc(0, 1)], [put(0, counter(8)), inc(0, 1)]], [counter(9), n], {}, 6],
    [[[put(0, n)], [put(0, counter(1)), inc(0, 1)], [inc(0, 5)]],
      [counter(2), n], { "/l/0": { "4@01": n, "4@02": counter(2) } }, 12],
    // The conflict moves as other items arrive and go.
    [[[put(1, counter(1)), inc(1, 1)], [put(1, counter(4))], [ins(0, f), del(1)]],
      [f, counter(4)], { "/l/1": { "4@01": counter(2), "4@02": counter(4) } }, 30],
  ]) {
    const branches = edits.map((branch, i) => author(base, `0${i + 1}`, ...branch).slice(base.length))
    const all = interleave(branches)
    assert.equal(all.length, orders)
    for (const order of all) {
      const seen = observe([...base, ...order])
      assert.deepEqual([seen.state.l.list, seen.conflicts], [list, conflicts])
      assert.deepEqual(seen, observe([...base, ...all[0]]))
    }
  }
})

test("generated histories agree with a reading of slots and successors", () => {
  let seed = 42
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ seed >>> 15, 1 | seed)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return (x ^ x >>> 14) >>> 0
  }
  const pick = list => list[random() % list.length]
  const values = [n, f, t, int(1), int(-2147483648), counter(0), counter(1), counter(-65), counter(2147483647)]
  const seen = { conflict: 0, mixed: 0, hidden: 0, repeat: 0, shifted: 0 }
  for (let round = 0; round < 60; round++) {
    const base = author([], "aa", create, ins(0, n), ins(1, counter(3)))
    const replicas = Object.fromEntries(["bb", "bb00", "0100"].map(a => [a, author(base, a, put(1, pick(values)))]))
    for (let step = 0; step < 16; step++) {
      const actor = pick(Object.keys(replicas)), before = replicas[actor]
      if (random() % 2) {
        replicas[actor] = join(before, replicas[pick(Object.keys(replicas))])
      } else {
        const { state: { l: { list } }, conflicts } = observe(before)
        const i = random() % (list.length || 1), winner = list[i], live = Object.values(conflicts["/l/" + i] ?? {})
        const edits = [ins(random() % (list.length + 1), pick(values))]
        if (winner) edits.push(put(i, pick(values)), del(i))
        if (winner && !(Math.abs(winner.counter) > 2147483647)) edits.push(put(i, winner))
        const counters = [winner, ...live].some(v => v?.counter)
        if (counters) edits.push(inc(i, pick([0, 1, -1, 64, 2147483647])), inc(i, 1))
        const edit = pick(edits)
        const after = replicas[actor] = author(before, actor, edit)
        if (live.length) seen.conflict++
        if (edit[0] === "inc" && live.some(v => !v.counter)) seen.mixed++
        if (edit[0] === "inc" && !winner.counter) seen.hidden++
        if (edit[0] === "put" && after.at(-1).action === "del" && after.length > before.length) seen.repeat++
        if (edit[0] === "inc" && live.length && i !== 1) seen.shifted++ // away from where it began
      }
      const { state, conflicts } = observe(replicas[actor])
      assert.deepEqual({ list: state.l.list, conflicts }, reread(replicas[actor]))
    }
  }
  assert.ok(Object.values(seen).every(count => count > 2), JSON.stringify(seen))
})

test("plain list histories are unchanged, and the plain profile stays plain", () => {
  for (const v of listVectors(42)) {
    const [plain, wide] = [listEdit, listCounterEdit].map(edit =>
      [["bb", v.left], [v.rightActor, v.right]].map(([actor, edits]) => edits.reduce((h, e) => edit(h, actor, e), v.base)))
    assert.deepEqual(wide, plain)
    assert.deepEqual(listCounterCut(join(...wide)), listCut(join(...plain)))
  }
  const one = author([], "aa", create, ins(0, counter(1)))
  for (const edit of [inc(0, 1), put(0, counter(1)), put(0, int(1)), ins(0, counter(1)), ins(0, int(1))]) {
    assert.throws(() => listEdit(one, "aa", edit), /within the profile/, JSON.stringify(edit))
  }
})

test("totals stay exact over 64 changes of 32-bit inputs", () => {
  for (const [value, total] of [[2147483647, "135291469761"], [-2147483648, "-135291469824"]]) {
    const full = author([], "aa", create, ins(0, counter(value)), ...Array(62).fill(inc(0, value)))
    assert.equal(full.length, 64)
    assert.deepEqual(items(full), [{ counter: total }])
    assert.throws(() => author(full, "aa", inc(0, 0)), /at most 64 changes/)
    assert.throws(() => observe([...full, full[0]]), /at most 64 changes/)
  }
  const still = author([], "aa", create, ins(0, counter(1)), ...Array(62).fill(inc(0, 0)))
  assert.deepEqual(author(still, "bb", put(0, counter(1))), still)
})

test("counter gaps leave actor sequences alone and keys are exact", () => {
  const key = "\ufeffa/~\u00e9"
  const base = [[["put", [key], { list: [] }], 63], [ins(0, counter(1), key)], [inc(0, 1, key), 200]]
    .reduce((h, [edit, start]) => listCounterEdit(h, "aa", edit, start), [])
  assert.deepEqual(base.map(tx => [tx.start, tx.seq]), [[63, 1], [64, 2], [200, 3]])
  const joined = join(author(base, "bb", put(0, counter(2147483647), key), inc(0, 1, key)), author(base, "cc", put(0, counter(3), key)))
  assert.deepEqual(observe(joined).state, { [key]: { list: [counter(3)] } })
  assert.deepEqual(observe(joined).conflicts, { "/\ufeffa~1~0\u00e9/0": { "201@bb": counter(2147483648), "201@cc": counter(3) } })
  const next = author(joined, "aa", inc(0, 1, key)).at(-1)
  assert.deepEqual([next.start, next.seq, next.hash], [203, 4, "7d991322439b196fe5163c04a4765a6b584b67021149f59eeb4026cb8cabec54"])
  const prototype = author([], "aa", ["put", ["__proto__"], { list: [] }], ins(0, counter(1), "__proto__"), inc(0, 1, "__proto__"))
  assert.deepEqual(observe(prototype).state, { ["__proto__"]: { list: [counter(2)] } })
})

test("refuse edits and histories outside the profile", () => {
  assert.deepEqual(observe([]), { state: {}, objects: {}, conflicts: {}, heads: [], graph: {}, actors: {} })
  const one = author([], "aa", create, ins(0, counter(1)), ins(1, int(1)))
  for (const bad of [
    inc(1, 1), inc(2, 1), inc(-1, 1), inc(0.5, 1), inc("0", 1), inc(0, "+1"), inc(0, "-0"), inc(0, "01"), inc(0, "1.5"), inc(0, ""),
    inc(0, "2147483648"), inc(0, "-2147483649"), ["inc", ["l", 0], 1], ["inc", ["l", 0], counter(1)], ["inc", ["l", 0]],
    ["inc", ["l", 0], "1", "1"], ["inc", ["l"], "1"], ["inc", ["l", 0, 0], "1"], inc(0, 1, "m"),
    ...[int("2147483648"), counter("-0"), { counter: 1 }, { int: 1 }, { uint: "1" }, { str: "1" }, { list: [] }, { map: {} },
      { null: false }, { bool: "true" }, { null: null, int: "1" }, {}, null, undefined].flatMap(v => [put(0, v), ins(0, v)]),
    ["put", ["l", 0]], ["put", ["l", 0], n, n], ["insert", ["l", 0]], ["insert", ["l", 0], n, n], ["del", ["l", 0], n],
    create, ["put", ["m"], { list: [] }], ["put", ["l"], counter(1)], ["del", ["l"]], ins(3, n), put(2, n), del(2), ["mark", ["l", 0], n],
  ]) assert.throws(() => listCounterEdit(one, "aa", bad), JSON.stringify(bad))
  assert.throws(() => author([], "aa", ["put", ["n"], counter(1)]), /empty list/)
  for (const actor of ["", "A0", "a", undefined]) assert.throws(() => listCounterEdit([], actor, create), /actor hex/)
  for (const start of [0, 3, 3.5, "4"]) assert.throws(() => listCounterEdit(one, "aa", inc(0, 1), start), /start above/)
  assert.throws(() => observe([...one].reverse()), /dependency order/)
  assert.throws(() => observe([...one, one[1]]), /dependency order/)
  assert.throws(() => observe(join(one, author(one.slice(0, 2), "aa", inc(0, 1)))), /actor forks/)
  assert.throws(() => observe(join(one, author([], "bb", create))), /single list/)
})
