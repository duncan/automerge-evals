import assert from "node:assert/strict"
import test from "node:test"
import { counterCut, counterEdit } from "../runner/counter-model.js"

const n = { null: null }, t = { bool: true }, f = { bool: false }
const int = i => ({ int: String(i) }), counter = i => ({ counter: String(i) })
const put = (value, key = "n") => ["put", [key], value]
const inc = (delta, key = "n") => ["inc", [key], String(delta)]
const del = (key = "n") => ["del", [key]]
const author = (history, actor, ...edits) => edits.reduce((h, edit) => counterEdit(h, actor, edit), history)
const observe = history => counterCut(history).observation
const id = tx => `${tx.start}@${tx.actor}`
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
// What one key holds: its winner first, then every candidate by ID if several.
const register = (history, key = "n") => [observe(history).state[key], observe(history).conflicts["/" + key]]
const last = history => {
  const { action, pred } = history.at(-1)
  return [action, ...pred]
}

// Every way to interleave independent branches, each kept in its own order.
function interleave(branches) {
  const open = branches.filter(b => b.length)
  if (!open.length) return [[]]
  return open.flatMap(b => interleave(open.map(o => o === b ? o.slice(1) : o)).map(rest => [b[0], ...rest]))
}

// A second reading of the same history, without order: successors decide which
// assignments remain, and each remaining counter sums the increments naming it.
function reread(history) {
  const state = {}, conflicts = {}
  for (const key of new Set(history.map(tx => tx.key))) {
    const remaining = history.filter(tx => tx.key === key && tx.action === "put").flatMap(tx => {
      const successors = history.filter(s => s.pred.includes(id(tx)))
      if (!tx.value.counter) return successors.length ? [] : [[tx, tx.value]]
      if (successors.some(s => s.action !== "inc")) return []
      return [[tx, counter(successors.reduce((sum, s) => sum + BigInt(s.delta), BigInt(tx.value.counter)))]]
    }).sort(([a], [b]) => b.start - a.start || Buffer.compare(Buffer.from(b.actor, "hex"), Buffer.from(a.actor, "hex")))
    if (!remaining.length) continue
    state[key] = remaining[0][1]
    if (remaining.length > 1) conflicts["/" + key] = Object.fromEntries(remaining.map(([tx, v]) => [id(tx), v]))
  }
  return { state, conflicts }
}

// The byte pins in the first test and the hash pins after it were synthetic
// edits also authored by the public API of Rust 0.13.0
// (5d528e77734afda035495be74805fbf32004ee8f) and, except where a plain value
// wins before an increment, of JavaScript 3.6.0
// (bc2d09ef52672fc7b1453d249c2995e9345ea381).
test("exact change bytes: integers, counters, increments and deletes", () => {
  const history = author([], "aa", put(counter(10)), inc(5), inc(0), put(counter(10)), put(int(-65)), put(n), del())
  assert.deepEqual(history.map(tx => tx.bytes), [
    "856f4a83b33d613401200001aa0101000000061503340142025602570170027f016e017f017f180a7f00",
    "856f4a83e08e2a80014801b33d61342e9377bc9c0a608ee9b712af65785d2809cd1629e7770018c6b88d8401aa020200000008150334014202560257017002710273027f016e017f057f14057f017f007f01",
    "856f4a83380287a7014801e08e2a8080507511c27538737a7b7f2039e0bcbe1fc02345d414f4de6f44934401aa030300000008150334014202560257017002710273027f016e017f057f14007f017f007f01",
    "856f4a83fe17939b014801380287a74774a166c957c58a2ef6d11b5b9a8b956f5cc0057d290c54b7eeb2bb01aa040400000008150334014202560257017002710273027f016e017f017f180a7f017f007f01",
    "856f4a8372b71bcf014901fe17939bd88c51fbdc88e39e50222f773649f2d9870164f40cb094747f54e97701aa050500000008150334014202560257027002710273027f016e017f017f24bf7f7f017f007f04",
    "856f4a8372d60d0501450172b71bcf2f60759a67cc39c5b38275d55b7d75b92747809c756365b1e381e98301aa06060000000715033401420256027002710273027f016e017f017f007f017f007f05",
    "856f4a8333ca0cb201450172d60d052125410400d1d3209b0f51921d6f693b7c0626a26a0878fbde9e8a3e01aa07070000000715033401420256027002710273027f016e017f037f007f017f007f06",
  ])
  // An increment names the assignment, never the increment before it.
  const [a, b, c] = history
  const { deps, hash, bytes, ...fields } = b
  assert.deepEqual(fields, { actor: "aa", seq: 2, start: 2, key: "n", action: "inc", delta: "5", pred: ["1@aa"] })
  assert.deepEqual([deps, hash], [[a.hash], "e08e2a8080507511c27538737a7b7f2039e0bcbe1fc02345d414f4de6f449344"])
  assert.deepEqual(c.pred, ["1@aa"])
  assert.deepEqual(counterCut([a, b]), {
    batch: [a.bytes, b.bytes],
    observation: {
      state: { n: counter(15) }, objects: {}, conflicts: {}, heads: [b.hash],
      graph: { [a.hash]: [], [b.hash]: [a.hash] }, actors: { [a.hash]: "aa", [b.hash]: "aa" },
    },
  })
})

test("a repeat put compares the type and the current total", () => {
  const ten = author([], "aa", put(counter(10))), fifteen = author(ten, "bb", inc(5))
  for (const [history, value] of [[ten, counter(10)], [fifteen, counter(15)], [author([], "aa", put(int(10))), int(10)]]) {
    const same = author(history, "bb", put(value))
    assert.notEqual(same, history)
    assert.deepEqual(same, history)
  }
  // The assigned value or an equal integer is a new assignment.
  for (const [history, value] of [[fifteen, counter(10)], [fifteen, int(15)], [ten, int(10)], [ten, n], [author([], "aa", put(int(10))), counter(10)]]) {
    const next = author(history, "bb", put(value))
    assert.deepEqual(last(next), ["put", "1@aa"])
    assert.deepEqual(register(next), [value, undefined])
  }
  assert.equal(author(fifteen, "bb", put(int(15))).at(-1).hash, "9b3a6edc4ef58ca5e80a76710d175c842dcd8f047dbbcc43dafbdbcfb37e948c")
})

test("one increment reaches every live counter once and removes other values", () => {
  const base = author([], "aa", put(t, "other"))
  const mixed = join(base, author(base, "bb", put(counter(0))), author(base, "bb00", put(counter(10))),
    author(base, "0100", put(int(20))), author(base, "cc", put(n)))
  const named = ["2@0100", "2@bb", "2@bb00", "2@cc"]
  assert.deepEqual(register(mixed), [n, { "2@0100": int(20), "2@bb": counter(0), "2@bb00": counter(10), "2@cc": n }])
  for (const [delta, low, high] of [[5, 5, 15], [0, 0, 10], [-64, -64, -54]]) {
    const after = author(mixed, "aa", inc(delta))
    assert.deepEqual(last(after), ["inc", ...named])
    assert.deepEqual(register(after), [counter(high), { "2@bb": counter(low), "2@bb00": counter(high) }])
    assert.deepEqual(last(author(after, "0100", inc(1))), ["inc", "2@bb", "2@bb00"])
  }
  // Actor indices follow the change's own table: aa, 0100, bb, bb00, cc.
  assert.equal(author(mixed, "aa", inc(5)).at(-1).hash, "3556d8b7722e196b71f6bec89b3a647aa6670908de0f85cc06a702e60f777b8e")
  assert.equal(author(mixed, "bb", inc(5)).at(-1).hash, "7ccd3bfcecc5e559cd83cb5c787e04b19869474b75e3d287f0699ec37dc60b3a")
  assert.deepEqual(observe(author(mixed, "aa", inc(5))).state.other, t)
})

test("the original put ranks a counter, whoever increments it last", () => {
  const base = author([], "aa", put(n, "other"))
  const low = author(base, "bb", put(counter(1)), inc(1), inc(1)), high = author(base, "bb00", put(counter(7)))
  const joined = join(low, high)
  assert.deepEqual(register(joined), [counter(7), { "2@bb": counter(3), "2@bb00": counter(7) }])
  // Repeating the winner keeps its ID and removes only the loser.
  const kept = author(joined, "cc", put(counter(7)))
  assert.deepEqual(last(kept), ["del", "2@bb"])
  assert.deepEqual(register(kept), [counter(7), undefined])
  assert.deepEqual(last(author(kept, "cc", inc(1))), ["inc", "2@bb00"])
  assert.deepEqual(last(author(joined, "cc", put(counter(3)))), ["put", "2@bb", "2@bb00"])
  assert.equal(kept.at(-1).hash, "7c2aaeeeea0feda2afe98f97e749494a80dc2c1a3de27d1da5cfe5d085050959")
  // Two counters can share a total, and both stay until something names them.
  const equal = join(author(low, "bb", inc(4)), high)
  assert.deepEqual(register(equal), [counter(7), { "2@bb": counter(7), "2@bb00": counter(7) }])
  assert.deepEqual(last(author(equal, "cc", del())), ["del", "2@bb", "2@bb00"])
  assert.equal(author(equal, "cc", del()).at(-1).hash, "a5df334b9b2430d015ed824b87db3f1201ee1c29b41ee36092f5169972e23fcf")
  // Numeric counter order: 10 exceeds 2 despite the smaller actor.
  const gap = join(counterEdit(base, "01", put(counter(1)), 10), high)
  assert.deepEqual(register(gap)[0], counter(1))
  // Predecessors follow operation order, but the actor table is sorted.
  const both = author(gap, "aa", inc(1))
  assert.deepEqual([...last(both), both.at(-1).hash], ["inc", "2@bb00", "10@01", "b2d088309ae3781d55fe3ba06a5ec00c8971bad26ce6eca0d0ae428081a0bea7"])
})

test("concurrent edits change only the assignments they name, in every order", () => {
  const base = author([], "aa", put(counter(7)))
  for (const [edits, expected, orders] of [
    [[[inc(10)], [inc(-6)], [inc(2)]], [counter(13), undefined], 6],
    [[[inc(10), inc(1)], [del()]], [undefined, undefined], 3],
    [[[inc(10), inc(1)], [put(counter(8)), inc(1)]], [counter(9), undefined], 6],
    [[[inc(1), put(int(3))], [inc(2), inc(3)]], [int(3), undefined], 6],
    [[[put(n)], [put(counter(1)), inc(1)], [inc(5)]], [counter(2), { "2@01": n, "2@02": counter(2) }], 12],
    [[[put(counter(1)), inc(1)], [put(counter(1)), inc(1)], [del()]], [counter(2), { "2@01": counter(2), "2@02": counter(2) }], 30],
  ]) {
    const branches = edits.map((list, i) => author(base, `0${i + 1}`, ...list).slice(base.length))
    const all = interleave(branches)
    assert.equal(all.length, orders)
    for (const order of all) {
      assert.deepEqual(register([...base, ...order]), expected)
      assert.deepEqual(observe([...base, ...order]), observe([...base, ...all[0]]))
    }
  }
})

test("generated histories agree with a reading of successors", () => {
  let seed = 42
  const pick = list => list[(seed = (Math.imul(seed, 1103515245) + 12345) >>> 0, seed >>> 8) % list.length]
  const values = [n, f, t, int(1), int(-2147483648), counter(0), counter(1), counter(-65), counter(2147483647)]
  const seen = { conflict: 0, mixed: 0, repeat: 0 }
  for (let round = 0; round < 60; round++) {
    const replicas = { aa: [], bb: [], bb00: [] }
    for (let step = 0; step < 16; step++) {
      const actor = pick(Object.keys(replicas)), before = replicas[actor], key = pick(["n", "n", "n", "a/~"])
      if (pick([0, 1, 2]) === 0) {
        replicas[actor] = join(before, replicas[pick(Object.keys(replicas))])
      } else {
        const live = Object.values(observe(before).conflicts["/" + key] ?? {})
        const winner = observe(before).state[key]
        const edits = [put(pick(values), key)]
        if (winner) edits.push(del(key))
        if (winner && !(Math.abs(winner.counter) > 2147483647)) edits.push(put(winner, key))
        if ([winner, ...live].some(v => v?.counter)) edits.push(inc(pick([0, 1, -1, 64, 2147483647]), key), inc(1, key))
        const edit = pick(edits)
        const after = replicas[actor] = author(before, actor, edit)
        if (live.length) seen.conflict++
        if (edit[0] === "inc" && live.some(v => !v.counter)) seen.mixed++
        if (edit[0] === "put" && after.at(-1)?.action === "del" && after.length > before.length) seen.repeat++
      }
      const { state, conflicts } = observe(replicas[actor])
      // Only the pointer escapes differ between the two readings.
      const pointers = Object.entries(conflicts).map(([p, c]) => [p.replaceAll("~1", "/").replaceAll("~0", "~"), c])
      assert.deepEqual({ state, conflicts: Object.fromEntries(pointers) }, reread(replicas[actor]))
    }
  }
  assert.ok(Object.values(seen).every(count => count > 2), JSON.stringify(seen))
})

test("totals stay exact over 64 changes of 32-bit inputs", () => {
  for (const [value, total] of [[2147483647, "137438953408"], [-2147483648, "-137438953472"]]) {
    const full = author([], "aa", put(counter(value)), ...Array(63).fill(inc(value)))
    assert.deepEqual(register(full)[0], { counter: total })
    assert.throws(() => author(full, "aa", inc(0)), /at most 64 changes/)
    assert.throws(() => observe([...full, full[0]]), /at most 64 changes/)
  }
  const still = author([], "aa", put(counter(1)), ...Array(63).fill(inc(0)))
  assert.deepEqual(author(still, "bb", put(counter(1))), still)
})

test("counter gaps leave actor sequences alone and keys are exact", () => {
  const key = "\ufeffa/~\u00e9", other = "\ufeffa/~e\u0301"
  const base = counterEdit([], "aa", put(counter(1), key), 63)
  const left = author(base, "bb", put(counter(2), key)), right = author(base, "cc", put(counter(3), key), put(n, other))
  const joined = join(left, right)
  assert.deepEqual(joined.map(tx => [tx.start, tx.seq]), [[63, 1], [64, 1], [64, 1], [65, 2]])
  assert.deepEqual(observe(joined).state, { [key]: counter(3), [other]: n })
  assert.deepEqual(observe(joined).conflicts, { "/\ufeffa~1~0\u00e9": { "64@bb": counter(2), "64@cc": counter(3) } })
  // The predecessor counter 64 takes a second byte when written signed.
  const next = author(joined, "aa", inc(1, key)).at(-1)
  assert.deepEqual([next.start, next.seq, next.hash], [66, 2, "0e25f4f8420ef2de66dd5fb7264fd9d59bd8495b200f271dcc4f5abf2e95e5f0"])
  const prototype = author([], "aa", put(counter(1), "__proto__"), inc(1, "__proto__"))
  assert.deepEqual(observe(prototype).state, { ["__proto__"]: counter(2) })
})

test("refuse edits and histories outside the profile", () => {
  assert.deepEqual(observe([]), { state: {}, objects: {}, conflicts: {}, heads: [], graph: {}, actors: {} })
  const one = author([], "aa", put(counter(1)), put(int(1), "i"))
  for (const bad of [
    inc(1, "i"), inc(1, "missing"), del("missing"), inc("+1"), inc("-0"), inc("01"), inc("1.5"), inc("2147483648"),
    inc("-2147483649"), inc(""), ["inc", ["n"], 1], ["inc", ["n"], counter(1)], ["inc", ["n"]], ["inc", ["n"], "1", "1"],
    put(int("2147483648")), put(counter("-0")), put({ counter: 1 }), put({ int: 1 }), put({ uint: "1" }), put({ str: "1" }),
    put({ map: {} }), put({ null: false }), put({ bool: "true" }), put({ null: null, int: "1" }), put({}), put(null), ["put", ["n"]],
    ["del", ["n"], n], ["insert", ["n"], n], put(n, ""), put(n, "\ud800"), put(n, 0), ["put", "n", n], ["put", ["n", "m"], n], ["put", [], n],
  ]) assert.throws(() => counterEdit(one, "aa", bad), JSON.stringify(bad))
  for (const actor of ["", "A0", "a", undefined]) assert.throws(() => counterEdit([], actor, put(n)), /actor hex/)
  for (const start of [0, 2, 2.5, "3"]) assert.throws(() => counterEdit(one, "aa", inc(1), start), /start above/)
  assert.throws(() => observe([...one].reverse()), /dependency order/)
  assert.throws(() => observe([...one, one[1]]), /dependency order/)
  assert.throws(() => observe(join(one, author(one.slice(0, 1), "aa", inc(1)))), /actor forks/)
})
