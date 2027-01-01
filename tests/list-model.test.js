import assert from "node:assert/strict"
import test from "node:test"
import { listCut, listEdit, listVectors } from "../runner/list-model.js"

const n = { null: null }, t = { bool: true }, f = { bool: false }
const create = ["put", ["l"], { list: [] }]
const ins = (i, v, key = "l") => ["insert", [key, i], v]
const put = (i, v, key = "l") => ["put", [key, i], v]
const del = (i, key = "l") => ["del", [key, i]]
const author = (history, actor, ...edits) => edits.reduce((h, edit) => listEdit(h, actor, edit), history)
const observe = history => listCut(history).observation
const letters = history => Object.values(observe(history).state)[0].list
  .map(v => v.bool === undefined ? "n" : v.bool ? "t" : "f").join("")
const id = tx => `${tx.start}@${tx.actor}`
const join = (left, right) => [...left, ...right.filter(tx => !left.some(l => l.hash === tx.hash))]

// Every way to interleave independent branches, each kept in its own order.
function interleave(branches) {
  const open = branches.filter(b => b.length)
  if (!open.length) return [[]]
  return open.flatMap(b => interleave(open.map(o => o === b ? o.slice(1) : o)).map(rest => [b[0], ...rest]))
}

// The byte pins in the next four tests were synthetic edits also authored by
// the public APIs of Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f)
// and JavaScript 3.6.0 (bc2d09ef52672fc7b1453d249c2995e9345ea381).
test("exact change bytes: element and latest value stay separate", () => {
  const history = author([], "aa", create, ins(0, t), ins(1, f), ins(0, n), put(1, f), put(1, n), ins(2, t), del(1), ins(1, f))
  const [a, b, c, , e, , , h] = history
  assert.deepEqual([a, b, c, e, h].map(tx => tx.bytes), [
    "856f4a83dc5c3228011d0001aa010100000005150334014202560270027f016c017f027f007f00",
    "856f4a831b1b0fb6014501dc5c322838b8325b193483daa96162027db02af4062c9667ab1797d73a37af9f01aa02020000000701020202130234024202560270027f007f017f0000017f017f027f00",
    "856f4a8322e61bac0149011b1b0fb6b80709657974ebe3c406183004fb58fc385d9b270527d79c5d6756a001aa030300000008010202021102130234024202560270027f007f017f007f0200017f017f017f00",
    "856f4a8363de36a9015001bd946969e51a134b172191c6de7bf94e8949cdd94d7dc72c173f0b742f81b8eb01aa05050000000a01020202110213023401420256027002710273027f007f017f007f02017f017f017f017f007f02",
    "856f4a83c37c54a401500176f0a82fbcabd626c9825889646020c43a71b2b133ac14a8f9a333f44026c40e01aa08080000000a01020202110213023401420256027002710273027f007f017f007f02017f037f007f017f007f06",
  ])
  assert.deepEqual(history.slice(1).map(tx => [tx.action, tx.elem, tx.pred]), [
    ["insert", "_head", []], ["insert", "2@aa", []], ["insert", "_head", []],
    ["put", "2@aa", ["2@aa"]], ["put", "2@aa", ["5@aa"]], ["insert", "2@aa", []],
    ["del", "2@aa", ["6@aa"]], ["insert", "4@aa", []], // skips the slot known to be deleted
  ])
  const { pred, deps, hash, bytes, ...fields } = a
  assert.deepEqual(fields, { actor: "aa", seq: 1, start: 1, action: "makeList", object: "_root", key: "l" })
  assert.deepEqual([pred, deps, hash], [[], [], "dc5c322838b8325b193483daa96162027db02af4062c9667ab1797d73a37af9f"])
  assert.deepEqual(listCut([a, b]), {
    batch: [a.bytes, b.bytes],
    observation: {
      state: { l: { list: [t] } }, objects: { "/l": "1@aa" }, conflicts: {}, heads: [b.hash],
      graph: { [a.hash]: [], [b.hash]: [a.hash] }, actors: { [a.hash]: "aa", [b.hash]: "aa" },
    },
  })
})

test("list, element and predecessor actors share one table", () => {
  const base = author(author([], "cc", create), "ee", ins(0, n))
  const joined = join(author(base, "01", put(0, t)), author(base, "bb", put(0, f)))
  assert.deepEqual(observe(joined).conflicts, { "/l/0": { "3@01": t, "3@bb": f } })
  for (const [edit, action, pred, hash] of [
    [put(0, n), "put", ["3@01", "3@bb"], "eaf5e061541760ced3d1eb7510e15a3b8fb261e798097127bbb828d06246e574"],
    [del(0), "del", ["3@01", "3@bb"], "f547249522990f385bab6017b455903e40f470d5bc90ff536730c39be43e03f7"],
    [put(0, f), "del", ["3@01"], "92d6b00fe4904085a5b12ec1684e5339e2f50718bc2ff5bbe24a7c2f106d65cf"],
  ]) {
    const tx = author(joined, "aa", edit).at(-1)
    assert.deepEqual([tx.action, tx.elem, tx.pred, tx.hash], [action, "2@ee", pred, hash])
  }
  const after = author(joined, "aa", put(0, n), ins(1, t)).at(-1)
  assert.equal(after.hash, "3ce57beb517e218f17136f260005b18c8c2685d27fb82b06fbb37edcc90807dd")
})

test("equal values conceal sibling order until the next put", () => {
  const base = author([], "aa", create, ins(0, t), put(0, f))
  const joined = join(author(base, "bb", ins(1, f)), author(base, "bb00", ins(1, f)))
  assert.deepEqual(joined.slice(-2).map(tx => tx.elem), ["2@aa", "2@aa"])
  assert.equal(letters(joined), "fff")
  const end = join(author(joined, "bb", put(1, t)), author(joined, "bb00", put(1, t)))
  assert.deepEqual(end.slice(-2).map(tx => tx.elem), ["4@bb00", "4@bb00"])
  assert.deepEqual(observe(end).conflicts, { "/l/1": { "5@bb": t, "5@bb00": t } })
  assert.deepEqual(observe(end).heads, [
    "94934f32703d9e7479336022cc2491cd9dc59c670eabd7b78f74199c1268297a",
    "c079b5b99e498d6def1a8625d54a6a7e52d534232006e48bfb8fb9b353f91f76",
  ])
})

test("a deleted slot keeps its place and descendants in all delivery orders", () => {
  const base = author([], "aa", create, ins(0, t), ins(1, n))
  for (const [actor, hash] of [
    ["00", "fcef4411b6fe8fd3e4fc0e82e1c790f31e46447846e36c294c83afce8b53cfdd"],
    ["04", "332849ab7f182d44eb25cf9a52da7f70f8c565abb10880951dc66e1fea19112a"],
  ]) {
    const branches = [
      author(base, "01", ins(1, f), ins(2, t)), author(base, "02", ins(1, n)),
      author(base, "03", del(0)), author(base, actor, ins(0, t)),
    ].map(h => h.slice(base.length))
    const orders = interleave(branches)
    assert.equal(orders.length, 60)
    for (const order of orders) {
      const joined = [...base, ...order]
      assert.equal(letters(joined), "tnftn")
      assert.equal(author(joined, "ff", ins(2, t)).at(-1).hash, hash)
    }
  }
})

// Each row: values after the base, join and three later edits, then the element
// and predecessors those edits name. Derived by hand from the schedules.
const expected = {
  "empty-middle": ["", "tnf", "ttf", "tt", "tft",
    ["2@bb00", "2@bb00"], ["2@bb", "2@bb"], ["3@bb"]],
  "counter-first": ["n", "ftn", "ftt", "ft", "fft",
    ["9@bb00", "9@bb00"], ["10@bb", "10@bb"], ["8@aa"]],
  "dead-sibling": ["n", "ntf", "nff", "nfnf", "nfn",
    ["4@bb00", "4@bb00"], ["4@bb00"], ["3@bb", "3@bb"]],
  "late-tombstones": ["nnn", "nftf", "nfnf", "nftnf", "nftn",
    ["5@bb00", "5@bb00"], ["3@aa"], ["6@bb00", "6@bb00"]],
  "put-delete": ["nn", "ntf", "ntn", "ntnf", "ntf",
    ["3@aa", "4@bb00"], ["3@aa"], ["3@aa", "6@bb"]],
  "different-puts": ["n", "f", "tf", "tf", "t",
    ["_head"], ["2@aa", "3@bb"], ["2@aa", "3@bb00"]],
  "equal-puts": ["nn", "nt", "n", "nf", "nn",
    ["3@aa", "4@bb", "4@bb00"], ["2@aa"], ["6@bb00", "6@bb00"]],
  "both-delete": ["nft", "nt", "ntt", "nt", "nf",
    ["2@aa"], ["4@aa", "4@aa"], ["6@bb", "6@bb"]],
  "shifted-replace": ["nn", "t", "n", "nt", "t",
    ["3@aa", "4@0100", "4@bb"], ["3@aa"], ["3@aa", "6@bb"]],
  "seeded-42": ["f", "fff", "ftf", "fntf", "fnf",
    ["66@bb00", "66@bb00"], ["64@aa"], ["66@bb00", "67@bb"]],
}

function run({ base, left, right, next, last, fresh, rightActor = "bb00" }) {
  const branches = [author(base, "bb", ...left), author(base, rightActor, ...right)]
  const joined = join(...branches)
  const steps = [joined]
  for (const [actor, edit] of [["bb", next], [rightActor, last], ["bc", fresh]]) {
    steps.push(author(steps.at(-1), actor, edit))
  }
  return { base, branches, steps, end: steps.at(-1) }
}

// A second order: visit siblings by descending ID, each followed by everything
// beneath it. Options break one rule to show that these histories would notice.
function tree(history, { actorFirst = false, latest = false, flatten = false } = {}) {
  const byActor = (a, b) => a.actor === b.actor ? 0 : a.actor < b.actor ? -1 : 1
  const byId = (a, b) => a.start - b.start || byActor(a, b)
  const compare = actorFirst ? (a, b) => byActor(a, b) || byId(a, b) : byId
  const gone = new Set(history.flatMap(tx => tx.pred))
  const inserts = history.filter(tx => tx.action === "insert")
  const values = new Map(inserts.map(slot => [id(slot), history
    .filter(tx => tx === slot || (tx.action === "put" && tx.elem === id(slot)))
    .filter(tx => !gone.has(id(tx))).sort(byId)]))
  const rank = slot => latest ? values.get(id(slot)).at(-1) ?? slot : slot
  const parent = slot => {
    let elem = slot.elem
    while (flatten && elem !== "_head" && !values.get(elem).length) elem = inserts.find(s => id(s) === elem).elem
    return elem
  }
  const visit = elem => inserts.filter(s => parent(s) === elem).sort((a, b) => compare(rank(b), rank(a)))
    .flatMap(s => [...values.get(id(s)).slice(-1).map(id), ...visit(id(s))])
  return visit("_head")
}
const value = (history, op) => history.find(tx => id(tx) === op).value

test("ten histories: joined values, later targets and every delivery order", () => {
  const vectors = listVectors(42)
  assert.deepEqual(vectors.map(v => v.id), Object.keys(expected))
  for (const v of vectors) {
    assert.deepEqual(Object.keys(v), ["id", "base", "left", "right", "next", "last", "fresh", "rightActor"])
    const { base, branches, steps, end } = run(v)
    const [first, ...rest] = expected[v.id]
    assert.equal(letters(base), first, v.id)
    assert.deepEqual(steps.map(letters), rest.slice(0, 4), v.id)
    assert.deepEqual(end.slice(-3).map(tx => [tx.elem, ...tx.pred]), rest.slice(4), v.id)
    assert.deepEqual(end.slice(-3).map(tx => [tx.actor, tx.deps]), [
      ["bb", observe(steps[0]).heads], [v.rightActor, [end.at(-3).hash]], ["bc", [end.at(-2).hash]],
    ])
    for (const order of interleave(branches.map(h => h.slice(base.length)))) {
      assert.deepEqual(observe([...base, ...order]), observe(steps[0]), v.id)
    }
    for (const h of [base, ...branches, ...steps]) {
      const [{ list }] = Object.values(observe(h).state)
      assert.deepEqual(tree(h).map(op => value(h, op)), list, v.id)
    }
  }
})

test("order faults change a visible value in at least one history", () => {
  const cuts = listVectors(42).flatMap(v => run(v).steps)
  for (const fault of ["actorFirst", "latest", "flatten"]) {
    const caught = cuts.some(h => {
      const values = tree(h, { [fault]: true }).map(op => value(h, op))
      return JSON.stringify(values) !== JSON.stringify(Object.values(observe(h).state)[0].list)
    })
    assert.ok(caught, fault)
  }
})

test("staged tombstones, moving conflicts, equal candidates and double deletes", () => {
  const vectors = Object.fromEntries(listVectors(0).map(v => [v.id, run(v)]))
  const late = vectors["late-tombstones"]
  const [left, right] = late.branches
  const suffix = right.slice(late.base.length)
  assert.deepEqual([0, 1, 2, 3].map(i => letters([...left, ...suffix.slice(0, i)])), ["n", "nt", "ntf", "nftf"])

  const pair = { "3@bb": t, "3@bb00": f }
  assert.deepEqual(vectors["different-puts"].steps.map(h => observe(h).conflicts),
    [{ "/a~1~0/0": pair }, { "/a~1~0/1": pair }, {}, {}])
  assert.deepEqual(vectors["equal-puts"].steps.map(h => observe(h).conflicts),
    [{ "/a~1~0/1": { "4@bb": t, "4@bb00": t } }, {}, {}, {}])

  assert.deepEqual(vectors["shifted-replace"].steps.map(h => observe(h).conflicts),
    [{ "/a~1~0/0": { "4@bb": t, "4@0100": f } }, {}, {}, {}])

  const { base, branches } = vectors["both-delete"]
  assert.deepEqual(branches.map(h => h.slice(base.length).map(tx => [tx.action, tx.start, ...tx.pred])),
    [[["del", 5, "3@aa"]], [["del", 5, "3@aa"]]])
})

test("counter gaps leave actor sequences alone; the seed only varies an exact key", () => {
  const [a, b] = [listVectors(1), listVectors(2)]
  assert.deepEqual(a, listVectors(1))
  assert.deepEqual(a.slice(0, -1), b.slice(0, -1))
  assert.deepEqual(a[1].base.map(tx => [tx.start, tx.seq]), [[1, 1], [8, 2]])
  const seeded = a.at(-1)
  assert.deepEqual(seeded.base.map(tx => [tx.start, tx.seq]), [[63, 1], [64, 2], [65, 3]])
  const [{ key }] = seeded.base
  assert.match(key, /^\ufeff\/~[0-9a-f]{8}$/)
  assert.notEqual(key, b.at(-1).base[0].key)
  assert.deepEqual(Object.keys(observe(seeded.base).state), [key])
  assert.deepEqual(observe(seeded.base).objects, { [`/${key.replace("/~", "~1~0")}`]: "63@aa" })
  assert.ok(seeded.base[0].bytes.includes(Buffer.from(key).toString("hex")))
  // One byte for the unsigned list counter 63, two for the signed element 64.
  assert.ok(run(seeded).branches[0].at(-1).bytes.includes("7f017f3f7f017fc000"))

  // The same schedule at a/~ has a head observed in Rust 0.13.0 and JavaScript 3.6.0.
  const k = "a/~"
  const base = [[["put", [k], { list: [] }], 63], [ins(0, t, k)], [put(0, f, k)]]
    .reduce((h, [edit, start]) => listEdit(h, "aa", edit, start), [])
  const { end } = run({
    base, left: [ins(1, f, k)], right: [ins(1, f, k)], next: put(1, t, k), last: ins(1, n, k), fresh: del(2, k),
  })
  assert.deepEqual(observe(end).heads, ["a27c3fa04b9e2013d0a41f3277d61c4c6c035555f9f8127bb52e1654958a49f3"])
})

test("no-ops copy history; refuse edits and histories outside the profile", () => {
  const empty = author([], "aa", create), one = author(empty, "aa", ins(0, n))
  const same = author(one, "bb", put(0, n))
  assert.notEqual(same, one)
  assert.deepEqual(same, one)
  assert.deepEqual(observe([]), { state: {}, objects: {}, conflicts: {}, heads: [], graph: {}, actors: {} })
  for (const edit of [
    create, ["put", ["m"], { list: [] }], ["del", ["l"]], ["put", ["l"], n], ins(0, n, "m"),
    ins(2, n), ins(-1, n), ins(0.5, n), put(1, n), del(1), ["del", ["l", "0"]], ["del", ["l", 0], n],
    ins(0, { list: [] }), put(0, { int: "1" }), put(0, { null: null, bool: true }), put(0), ["inc", ["l", 0], "1"],
    ["insert", ["l", 0, 0], n],
  ]) assert.throws(() => listEdit(one, "aa", edit), JSON.stringify(edit))
  assert.throws(() => author([], "aa", ins(0, n)), /item of the list/)
  assert.throws(() => author([], "aa", ["put", ["l"], { list: [n] }]), /empty list/)
  for (const actor of ["", "A0", "a"]) assert.throws(() => author([], actor, create), /actor hex/)
  for (const start of [0, 2, 2.5, "3"]) assert.throws(() => listEdit(one, "aa", del(0), start), /start above/)
  assert.throws(() => observe([...one].reverse()), /dependency order/)
  assert.throws(() => observe([...one, one[1]]), /dependency order/)
  assert.throws(() => observe([...one, { ...author(one, "bb", del(0)).at(-1), start: 2 }]), /above every dependency/)
  assert.throws(() => observe([...empty, ...author([], "bb", create)]), /single list/)
  for (const seed of [-1, 1.5, 2 ** 31, "1"]) assert.throws(() => listVectors(seed), /31-bit seed/)
})

test("a list key can also be a JavaScript prototype property", () => {
  const h = author([], "aa", ["put", ["__proto__"], { list: [] }], ins(0, n, "__proto__"))
  assert.deepEqual(observe(h).state, { ["__proto__"]: { list: [n] } })
})
