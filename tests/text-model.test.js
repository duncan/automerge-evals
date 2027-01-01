import assert from "node:assert/strict"
import test from "node:test"
import { Cursor, inspectFile } from "../runner/format.js"
import { textCut, textEdit } from "../runner/text-model.js"

const put = (text, key = "t") => ["put", [key], { text }]
const splice = (index, count, insert, key = "t") => ["splice", [key], index, count, insert]
const author = (history, actor, ...edits) => edits.reduce((h, edit) => textEdit(h, actor, edit), history)
const observe = history => textCut(history).observation
const read = history => Object.values(observe(history).state)[0].text
const join = (...branches) => [...new Map(branches.flat().map(tx => [tx.hash, tx])).values()]
const last = history => history.at(-1).ops.map(op => [op.id, op.action, op.elem, op.value?.str ?? op.pred[0]])

// Every way to interleave independent branches, each kept in its own order.
function interleave(branches) {
  const open = branches.filter(b => b.length)
  if (!open.length) return [[]]
  return open.flatMap(b => interleave(open.map(o => o === b ? o.slice(1) : o)).map(rest => [b[0], ...rest]))
}

// A second reading of the same operations, without regard to their order of
// arrival: visit the tree of insertions by descending ID, each followed by
// everything beneath it. Options break one rule each.
function tree(history, { ascending = false, actorFirst = false, drop = false, flatten = false } = {}) {
  const ops = history.flatMap(tx => tx.ops)
  const gone = new Set(ops.filter(op => op.action === "del").flatMap(op => op.pred))
  const inserts = new Map(ops.filter(op => op.action === "insert").map(op => [op.id, op]))
  const split = id => [Number(id.split("@")[0]), Buffer.from(id.split("@")[1], "hex")]
  const order = (a, b) => {
    const [[m, x], [n, y]] = [split(a.id), split(b.id)]
    const byActor = Buffer.compare(y, x)
    return (actorFirst && byActor || n - m || byActor) * (ascending ? -1 : 1)
  }
  const parent = ({ elem }) => {
    while (flatten && gone.has(elem)) elem = inserts.get(elem).elem
    return elem
  }
  const children = Map.groupBy(inserts.values(), parent)
  const slots = [], stack = [...(children.get("_head") ?? [])].sort(order).reverse()
  while (stack.length) {
    const op = stack.pop(), dead = gone.has(op.id)
    slots.push({ id: op.id, scalar: op.value.str, dead })
    if (!(drop && dead)) stack.push(...(children.get(op.id) ?? []).sort(order).reverse())
  }
  return slots
}
const live = slots => slots.filter(slot => !slot.dead)
const spell = slots => live(slots).map(slot => slot.scalar).join("")

// The operations that a splice should write, from that second reading.
function expected(history, actor, [, , index, count, insert], fault) {
  const slots = tree(history), visible = live(slots), ops = history.flatMap(tx => tx.ops)
  if (fault === "utf16") index = [...spell(slots).slice(0, index)].length
  const targets = visible.slice(index, index + count)
  if (fault === "dropEqual" && targets.map(s => s.scalar).join("") === insert) return []
  const counters = fault === "changeStart" ? history.map(tx => tx.start) : ops.map(op => Number(op.id.split("@")[0]))
  let next = 1 + Math.max(...counters)
  let elem = visible[index - 1]?.id ?? "_head"
  if (fault === "deadAnchor") {
    const end = visible[index] ? slots.indexOf(visible[index]) : slots.length
    elem = slots[end - 1]?.id ?? "_head"
  }
  const object = ops[0].id, id = () => `${next++}@${actor}`
  const inserts = () => [...insert].map(scalar => {
    const op = { id: id(), action: "insert", object, elem, value: { str: scalar }, pred: [] }
    if (fault !== "sameGap") elem = op.id
    return op
  })
  const deletes = () => targets.map(t => ({ id: id(), action: "del", object, elem: t.id, pred: [t.id] }))
  if (fault === "deleteFirst") return [...deletes(), ...inserts()]
  return [...inserts(), ...deletes()]
}

// Read the operations back from the bytes, which the model itself never does.
function decode(bytes) {
  const file = Buffer.from(bytes, "hex"), { broken, chunks } = inspectFile(file)
  assert.deepEqual([[...broken], chunks.length, chunks[0].trailing], [[], 1, 0])
  const [{ hash, deps, actor, seq, columns }] = chunks
  const fail = rule => { throw Error(rule) }
  const c = new Cursor(file, fail)
  c.take(8)
  assert.equal(c.uleb(), 1)
  const body = new Cursor(c.sized(), fail)
  body.take(32 * body.uleb())
  body.sized()
  body.uleb()
  const start = body.uleb()
  assert.deepEqual([body.leb(true), body.sized().length], [0n, 0]) // no time or message
  const table = [actor, ...Array.from({ length: body.uleb() }, () => body.sized().toString("hex"))]
  assert.deepEqual(table.slice(1), [...new Set(table.slice(1))].filter(a => a !== actor).sort())
  const raw = new Cursor(columns.get(87), fail), at = (spec, i) => columns.get(spec)[i] ?? null
  const used = new Set([0])
  const ref = (by, counter) => {
    used.add(by)
    return `${counter}@${table[by]}`
  }
  let p = 0
  const ops = Array.from({ length: columns.rows }, (_, i) => {
    const pred = Array.from({ length: at(112, i) }, () => ref(at(113, p), at(115, p++)))
    const id = `${start + i}@${actor}`, action = at(66, i), meta = at(86, i)
    if (action === 4) {
      assert.deepEqual([at(2, i), at(19, i), at(52, i), meta], [null, null, false, 0])
      return { id, action: "makeText", object: "_root", key: Buffer.from(at(21, i), "hex").toString(), pred }
    }
    const elem = at(17, i) === null ? at(19, i) === 0 && "_head" : ref(at(17, i), at(19, i))
    const op = { id, action: { 1: "insert", 3: "del" }[action], object: ref(at(1, i), at(2, i)), elem }
    assert.deepEqual([at(21, i), at(52, i), meta % 16], [null, action === 1, action === 1 ? 6 : 0])
    return { ...op, ...(action === 1 ? { value: { str: raw.take(meta >> 4).toString() } } : {}), pred }
  })
  assert.ok(raw.done)
  assert.equal(used.size, table.length)
  return { actor, seq, start, ops, deps, hash, bytes }
}

// The bytes and hashes pinned in this file were synthetic edits also authored by the
// public API of Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f),
// JavaScript 3.6.0 (bc2d09ef52672fc7b1453d249c2995e9345ea381) and the Swift
// package over Rust at 8de0a598328a001f91c9506797c7f378b107e8b7 in
// https://github.com/duncan/automerge-swift. All three share Rust code.
test("exact change bytes: a splice inserts a chain and then deletes", () => {
  const history = author([], "aa", put(""), splice(0, 0, "aé💡b"), splice(1, 2, ""), splice(1, 0, "XY"), splice(1, 1, "Z"), splice(4, 0, "!"))
  assert.deepEqual(history.map(tx => tx.bytes), [
    "856f4a837cf17f81011d0001aa010100000005150334014202560270027f0174017f047f007f00",
    "856f4a83ba13e34d015b017cf17f8100f9366b38ac6d51b194d06b8956d2b8fd3a9ecb356516b3379d034001aa02020000000901020202110413053402420256055708700204000401000103007e00020201000404017c1626461661c3a9f09f92a1620400",
    "856f4a83913288c1015201ba13e34d13a6fe254a835a3d09c1be08ee2c1b7e43de21b1e68ff7699a2765f901aa03060000000a01020202110213033401420256027002710273030200020102007e03010202030200020102007e0301",
    "856f4a833bbef241014e01913288c17841fea7aff1b1ba6bc3f3c78f2bf718a5b63d71eb21de0c6189af0801aa0408000000090102020211021303340242025602570270020200020102007e020600020201021658590200",
    "856f4a839fc3c4910159013bbef241799e55a41655911d1e00cf3410b543b8bc9b003916e57c40e251d27101aa050a0000000b010202021102130334034203560357017003710273020200020102007e02060001017e01037e16005a7e00017f007f08",
    "856f4a8355da5741014c019fc3c491434a25b62068e4af6dfad9089db66b09027f07c48fb9f8c79d760d9601aa060c000000090102020211021302340242025602570170027f007f017f007f0500017f017f16217f00",
  ])
  assert.deepEqual([2, 3, 4, 5, 6].map(n => read(history.slice(0, n))), ["aé💡b", "ab", "aXYb", "aZYb", "aZYb!"])
  const text = { object: "1@aa" }
  assert.deepEqual(history[4].ops, [
    { id: "10@aa", action: "insert", ...text, elem: "2@aa", value: { str: "Z" }, pred: [] },
    { id: "11@aa", action: "del", ...text, elem: "8@aa", pred: ["8@aa"] },
  ])
  const [a, b] = history
  assert.deepEqual(a, {
    actor: "aa", seq: 1, start: 1, ops: [{ id: "1@aa", action: "makeText", object: "_root", key: "t", pred: [] }],
    deps: [], hash: "7cf17f8100f9366b38ac6d51b194d06b8956d2b8fd3a9ecb356516b3379d0340", bytes: a.bytes,
  })
  assert.deepEqual(textCut([a, b]), {
    batch: [a.bytes, b.bytes],
    observation: {
      state: { t: { text: "aé💡b" } }, objects: { "/t": "1@aa" }, conflicts: {}, heads: [b.hash],
      graph: { [a.hash]: [], [b.hash]: [a.hash] }, actors: { [a.hash]: "aa", [b.hash]: "aa" },
    },
  })
  for (const tx of history) assert.deepEqual(decode(tx.bytes), tx)
})

test("initial content is part of the change that creates the text", () => {
  const [tx] = author([], "aa", put("aé💡b"))
  assert.equal(tx.hash, "092bb1bfd40b2a0286869a4784567c3e0d4b69a04549649a476242262d2bef02")
  assert.deepEqual(tx.ops.map(op => [op.id, op.elem]), [["1@aa", undefined], ["2@aa", "_head"], ["3@aa", "2@aa"], ["4@aa", "3@aa"], ["5@aa", "4@aa"]])
  assert.deepEqual(decode(tx.bytes), tx)
  // The next edit starts above the last scalar, not above the text.
  assert.deepEqual(last(author([tx], "aa", splice(4, 0, "!"))), [["6@aa", "insert", "5@aa", "!"]])
  // One more letter takes the whole change past 256 bytes, still uncompressed here.
  for (const [size, bytes, hash] of [
    [170, 256, "7c4c3691b1e060663a6ba32621bfde6b1b5e2b01252b51c736fd8a85c762127e"],
    [171, 257, "953d01fb183728631364bcf37ea8be1e4855d9fcd2d297f653a0bfaf4b14795a"],
  ]) {
    const [long] = author([], "aa", put("x".repeat(size)))
    assert.deepEqual([long.bytes.length / 2, long.bytes.slice(16, 18), long.hash], [bytes, "01", hash])
  }
})

test("text, element and predecessor actors share one table; deletions follow the text", () => {
  const base = author([], "cc", put("ab"))
  const joined = join(author(base, "aa", splice(1, 1, "X")), author(base, "bb", splice(1, 1, "Y")))
  assert.equal(read(joined), "aYX")
  const next = author(joined, "dd", splice(1, 2, "!"))
  assert.deepEqual(last(next), [["6@dd", "insert", "2@cc", "!"], ["7@dd", "del", "4@bb", "4@bb"], ["8@dd", "del", "4@aa", "4@aa"]])
  assert.equal(next.at(-1).hash, "8e8c7f9c25ebafefd0cdbddefe44bd12f712eca7f4ee7f87d82e58664f182d94")
  assert.deepEqual(next.at(-1).deps, [
    "6713f1b89031846115ccbdf774a20b4ec56778f142bca3b27a2a1924567ffdbd",
    "fb038f3efde1a17ebe0a624055bee00c83912ee6f839ee1c61757d4ca7792b83",
  ])
  assert.deepEqual(decode(next.at(-1).bytes), next.at(-1))
})

// Each row: the base, independent branches and the joined text, by hand.
// A branch is an actor and its edits, one change each.
const backward = word => [...word].reverse().map(c => splice(1, 0, c))
const cases = {
  "forward runs stay whole": ["[]", [["aa", splice(1, 0, "cat")], ["bb", splice(1, 0, "dog")]], "[dogcat]"],
  "backward typing interleaves": ["[]", [["aa", ...backward("cat")], ["bb", ...backward("dog")]], "[dcoagt]"],
  "two replacements": ["[old]", [["aa", splice(1, 3, "cat")], ["bb", splice(1, 3, "dog")]], "[dogcat]"],
  "equal replacements": ["[x]", [["aa", splice(1, 1, "x")], ["bb", splice(1, 1, "x")]], "[xx]"],
  "new text precedes what it replaces": ["[old]", [["aa", splice(1, 3, "new")], ["bb", splice(5, 0, "."), splice(2, 0, "!")]], "[new!]."],
  "a replacement inserts first": ["[x]", [["aa", splice(1, 1, "A")], ["bb", splice(1, 0, "B")]], "[BA]"],
  "a deletion and then an insertion": ["[x]", [["aa", splice(1, 1, ""), splice(1, 0, "A")], ["bb", splice(1, 0, "B")]], "[AB]"],
  "a deleted scalar keeps its descendants": ["[x]", [["aa", splice(1, 1, "")], ["bb", splice(2, 0, "!?")], ["cc", splice(1, 0, "H")]], "[H!?]"],
  "a deleted scalar keeps its place": ["[x]", [["aa", splice(1, 1, ""), splice(1, 0, "A")],
    ["bb", splice(3, 0, "."), splice(3, 0, "."), splice(3, 0, "."), splice(2, 0, "!")]], "[A!]..."],
  "overlapping deletions": ["abcd", [["aa", splice(0, 3, "")], ["bb", splice(1, 3, "")]], ""],
  "a late descendant of an emptied text": ["x", [["aa", splice(0, 1, "")], ["bb", splice(1, 0, "!")]], "!"],
  "a longer actor breaks the tie": ["[]", [["bb", splice(1, 0, "b")], ["bb00", splice(1, 0, "c")]], "[cb]"],
  // 10@bb comes before 9@bb00: numeric order, not text or actor order.
  "counters before actors": ["[abcde]", [["bb", splice(7, 0, "."), splice(1, 0, "1")], ["bb00", splice(1, 0, "2")]], "[12abcde]."],
  "astral scalars": ["💡💡x", [["aa", splice(1, 1, "é")], ["bb", splice(2, 1, "\u0301")]], "💡é\u0301"],
}
function branches([text, edits]) {
  const base = author([], "01", put(text))
  return { base, parts: edits.map(([actor, ...rest]) => author(base, actor, ...rest).slice(base.length)) }
}

test("joined order, every delivery order and the next edit at every position", () => {
  for (const [name, row] of Object.entries(cases)) {
    const { base, parts } = branches(row), joined = [...base, ...parts.flat()]
    assert.equal(read(joined), row[2], name)
    for (const order of interleave(parts)) assert.deepEqual(observe([...base, ...order]), observe(joined), name)
    const size = [...row[2]].length
    for (let i = 0; i <= size; i++) for (const count of i < size ? [0, 1] : [0]) {
      const edit = splice(i, count, "^"), next = author(joined, "ff", edit).at(-1)
      assert.deepEqual(next.ops, expected(joined, "ff", edit), name)
      assert.deepEqual(next.deps, observe(joined).heads, name)
    }
  }
})

test("a published prefix can be typed into", () => {
  const base = author([], "01", put("[]")), he = author(base, "aa", splice(1, 0, "he"))
  assert.equal(read(join(author(he, "aa", splice(3, 0, "llo")), author(he, "bb", splice(3, 0, "!!")))), "[he!!llo]")
  assert.equal(read(join(author(base, "aa", splice(1, 0, "hello")), author(base, "bb", splice(1, 0, "!!")))), "[!!hello]")
})

test("which equal scalar was replaced decides the join", () => {
  for (const x of ["x", "💡", "\u0301"]) {
    const base = author([], "aa", put(x + x))
    for (const [actor, edit, joins, follow] of [
      ["bc", splice(0, 1, ""), [x + x, x], ["?" + x, "?"]],
      ["bc", splice(1, 0, "!"), [`${x}!${x}`, `${x}!${x}`], [`${x}?${x}`, `${x}?${x}`]],
      ["ba", splice(1, 0, "!"), [`${x}!${x}`, `${x}${x}!`], [`${x}?${x}`, `${x}?!`]],
    ]) for (const i of [0, 1]) {
      const replaced = author(base, "bb", splice(i, 1, x))
      assert.equal(replaced.length, 2)
      assert.equal(read(replaced), x + x)
      const joined = join(replaced, author(base, actor, edit))
      assert.equal(read(joined), joins[i])
      assert.equal(read(author(joined, "bb", splice(edit[4] ? 1 : 0, 1, "?"))), follow[i])
    }
  }
  const xx = author([], "aa", put("xx"))
  assert.deepEqual([0, 1].map(i => author(xx, "bb", splice(i, 1, "x")).at(-1).hash), [
    "b8c49b8486996d621f02dc48464d9982fb57608ad7c086c12b18b0771938e83a",
    "ab0154c26bfab4e8317f6a62f7b0b8c6025c80223ed8b788dc04cde25fe35983",
  ])
  const xxx = author([], "aa", put("xxx"))
  const joined = join(author(xxx, "bb", splice(0, 2, "AB")), author(xxx, "bc", splice(1, 0, "!")))
  const next = author(joined, "bb", splice(1, 1, "?"))
  assert.deepEqual([read(joined), read(next)], ["AB!x", "A?!x"])
  assert.equal(next.at(-1).hash, "dd9a6ba16942816a04f6cec3f6d4aeaec2b0e7ce90ddecaf97135d83eeac48bf")
})

test("generated histories agree with the tree, its edits and the decoded bytes", () => {
  let seed = 42
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ seed >>> 15, 1 | seed)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return (x ^ x >>> 14) >>> 0
  }
  const pick = list => list[random() % list.length]
  const write = max => Array.from({ length: random() % (max + 1) }, () => pick(["a", "a", "b", "💡", "\u0301", "\ufffc"])).join("")
  const faults = Object.fromEntries(["ascending", "actorFirst", "drop", "flatten",
    "utf16", "deadAnchor", "deleteFirst", "dropEqual", "changeStart", "sameGap"].map(f => [f, 0]))
  const seen = { noop: 0, erase: 0, replace: 0, equal: 0, empty: 0, joined: 0 }
  for (let round = 0; round < 60; round++) {
    const base = author([], "aa", put(write(4)))
    const replicas = { bb: base, bb00: base, "0100": base }
    for (let step = 0; step < 16; step++) {
      const actor = pick(Object.keys(replicas)), before = replicas[actor]
      if (random() % 3 === 0) {
        replicas[actor] = join(before, replicas[pick(Object.keys(replicas))])
        if (observe(replicas[actor]).heads.length > 1) seen.joined++
      } else {
        const scalars = [...read(before)], i = random() % (scalars.length + 1), count = random() % (Math.min(3, scalars.length - i) + 1)
        const old = scalars.slice(i, i + count).join(""), edit = splice(i, count, pick([write(3), old, ""]))
        const after = replicas[actor] = author(before, actor, edit), ops = expected(before, actor, edit)
        assert.equal(read(after), scalars.toSpliced(i, count, edit[4]).join(""))
        if (!count && !edit[4]) {
          assert.deepEqual([after, ops], [before, []])
          seen.noop++
          continue
        }
        const tx = after.at(-1)
        assert.equal(after.length, before.length + 1)
        assert.deepEqual(tx.ops, ops)
        assert.deepEqual(decode(tx.bytes), tx)
        for (const fault of ["utf16", "deadAnchor", "deleteFirst", "dropEqual", "changeStart", "sameGap"]) {
          if (JSON.stringify(expected(before, actor, edit, fault)) !== JSON.stringify(ops)) faults[fault]++
        }
        if (!edit[4]) seen.erase++
        else if (count) seen[edit[4] === old ? "equal" : "replace"]++
        if (!scalars.length) seen.empty++
      }
      const text = read(replicas[actor])
      assert.equal(spell(tree(replicas[actor])), text)
      for (const fault of ["ascending", "actorFirst", "drop", "flatten"]) {
        if (spell(tree(replicas[actor], { [fault]: true })) !== text) faults[fault]++
      }
    }
  }
  assert.ok(Object.values({ ...faults, ...seen }).every(count => count > 2), JSON.stringify({ ...faults, ...seen }))
})

test("each wrong order changes the text of a named case", () => {
  const caught = fault => Object.entries(cases).filter(([, row]) => {
    const { base, parts } = branches(row)
    return spell(tree([...base, ...parts.flat()], { [fault]: true })) !== row[2]
  }).map(([name]) => name)
  assert.ok(caught("ascending").includes("forward runs stay whole"))
  assert.ok(caught("actorFirst").includes("counters before actors"))
  assert.ok(caught("drop").includes("a late descendant of an emptied text"))
  assert.ok(caught("flatten").includes("a deleted scalar keeps its place"))
})

test("one edit is one change; the same operations in two changes have other heads", () => {
  const base = author([], "aa", put("[x]"))
  const whole = author(base, "bb", splice(1, 1, "A")), split = author(base, "bb", splice(1, 0, "A"), splice(2, 1, ""))
  assert.deepEqual(split.slice(1).flatMap(tx => tx.ops), whole[1].ops)
  assert.equal(read(split), read(whole))
  assert.notDeepEqual(observe(split).heads, observe(whole).heads)
  assert.deepEqual([whole[1].seq, split.at(-1).seq], [1, 2])
})

test("an empty splice changes nothing, and the next edit is unaffected", () => {
  const empty = author([], "aa", put("")), base = author(empty, "aa", splice(0, 0, "ab"))
  for (const [history, positions] of [[empty, [0]], [base, [0, 1, 2]]]) {
    for (const i of positions) for (const actor of ["aa", "bb"]) assert.equal(textEdit(history, actor, splice(i, 0, "")), history)
  }
  assert.deepEqual(author(base, "bb", splice(1, 0, ""), splice(1, 1, "")), author(base, "bb", splice(1, 1, "")))
  for (const i of [-1, 3, 0.5]) assert.throws(() => textEdit(base, "aa", splice(i, 0, "")), /range within/)
})

test("a resumed actor continues its sequence above everything it has received", () => {
  const base = author([], "aa", put("ab")), other = author(base, "bb", splice(2, 0, "xyz"))
  const resumed = author(other, "aa", splice(0, 2, "")).at(-1)
  assert.deepEqual([resumed.seq, resumed.start, resumed.deps], [2, 7, [other[1].hash]])
  assert.deepEqual(last(author([...other, resumed], "bb", splice(3, 0, "!"))), [["9@bb", "insert", "6@bb", "!"]])
})

test("element counters 63 and 64 take one and two signed bytes", () => {
  const history = author([], "aa", put("x".repeat(62)), splice(62, 0, "ab"), splice(62, 1, ""), splice(61, 1, ""))
  assert.deepEqual(history.slice(2).map(tx => tx.ops[0].elem), ["64@aa", "63@aa"])
  for (const tx of history) assert.deepEqual(decode(tx.bytes), tx)
  assert.equal(history.at(-1).hash, "30aa3c9f68ce2288f7a8112d579092e3b07d9f1b42dab98e25fee3ce15964e46")
})

test("scalars and keys are exact", () => {
  const text = "\ufeffe\u0301\u00e9\u212b\u00c5\0\r\n\ufffc👩\u200d💻🇬🇧\u2028"
  const scalars = [...text], history = author([], "aa", put(text))
  assert.equal(read(history), text)
  assert.equal(history[0].ops.length, 1 + scalars.length)
  assert.equal(scalars.length, 16)
  // Deleting one scalar never takes its neighbor, whatever they look like together.
  for (const i of scalars.keys()) assert.equal(read(author(history, "bb", splice(i, 1, ""))), scalars.toSpliced(i, 1).join(""))
  const spelled = author(author([], "aa", put("\u00e9")), "aa", splice(0, 1, "e\u0301"))
  assert.equal(spelled.at(-1).ops.length, 3)
  assert.equal(read(spelled), "e\u0301")

  const key = "\ufeffa/~e\u0301", named = author([], "aa", put("", key), splice(0, 0, "a", key))
  assert.deepEqual(observe(named).state, { [key]: { text: "a" } })
  assert.deepEqual(observe(named).objects, { "/\ufeffa~1~0e\u0301": "1@aa" })
  assert.deepEqual(decode(named[0].bytes), named[0])
  assert.throws(() => textEdit(named, "aa", splice(0, 0, "a", "\ufeffa/~\u00e9")), /splice of the text/)
  assert.deepEqual(observe(author([], "aa", put("a", "__proto__"))).state, { ["__proto__"]: { text: "a" } })
})

test("an observation has exactly the six required fields", () => {
  const fields = ["state", "objects", "conflicts", "heads", "graph", "actors"]
  const empty = author([], "aa", put("", "a/~")), full = author(empty, "aa", splice(0, 0, "x\ufffc", "a/~"))
  for (const history of [[], empty, full, author(full, "aa", splice(0, 2, "", "a/~"))]) {
    assert.deepEqual(Object.keys(textCut(history)), ["batch", "observation"])
    // No spans or marks, which an adapter may add and a caller checks separately.
    assert.deepEqual(Object.keys(observe(history)), fields)
    assert.deepEqual(observe(history).conflicts, {})
  }
  assert.deepEqual(textCut([]), { batch: [], observation: { state: {}, objects: {}, conflicts: {}, heads: [], graph: {}, actors: {} } })
  assert.deepEqual([observe(empty).state, observe(empty).objects], [{ "a/~": { text: "" } }, { "/a~1~0": "1@aa" }])
})

test("histories are immutable and share nothing with an observation", () => {
  const base = author([], "aa", put("ab")), copy = structuredClone(base)
  const next = author(base, "aa", splice(0, 1, "x")), tx = next.at(-1)
  assert.deepEqual(base, copy)
  for (const value of [base, next, tx, tx.deps, tx.ops, ...tx.ops, tx.ops[0].value, tx.ops[1].pred]) assert.ok(Object.isFrozen(value))
  observe(next).graph[tx.hash].push("changed")
  assert.deepEqual(observe(next).graph[tx.hash], [base[0].hash])
})

test("limits count changes, actors and every operation, not the length of the text", () => {
  const full = author([], "aa", put("x".repeat(511)))
  assert.equal(read(full).length, 511)
  assert.throws(() => author([], "aa", put("x".repeat(512))), /512 operations/)
  assert.throws(() => textEdit(full, "aa", splice(0, 1, "")), /512 operations/)
  assert.equal(textEdit(full, "bb", splice(0, 0, "")), full)
  const half = author([], "aa", put("x".repeat(256)), splice(0, 255, ""))
  assert.equal(read(half), "x")
  for (const edit of [splice(0, 1, ""), splice(0, 0, "y")]) assert.throws(() => textEdit(half, "aa", edit), /512 operations/)
  const base = author([], "aa", put("x".repeat(255)))
  const wide = [author(base, "bb", splice(0, 128, "")), author(base, "cc", splice(0, 128, ""))]
  assert.equal(read(join(...wide)).length, 127)
  assert.throws(() => observe(join(...wide, author(base, "dd", splice(0, 1, "")))), /512 operations/)

  const long = author([], "aa", put(""), ...Array(63).fill(splice(0, 0, "x")))
  assert.equal(long.length, 64)
  assert.equal(textEdit(long, "aa", splice(0, 0, "")), long)
  assert.throws(() => textEdit(long, "aa", splice(0, 1, "")), /64 changes/)
  const crowd = Array.from({ length: 15 }, (_, i) => String(i + 10)).reduce((h, a) => author(h, a, splice(0, 0, "x")), author([], "aa", put("")))
  assert.equal(read(author(crowd, "24", splice(0, 0, "y"))), "y" + "x".repeat(15))
  assert.throws(() => textEdit(crowd, "bb", splice(0, 0, "y")), /16 actors/)
  assert.throws(() => author([], "aa", put("", "é".repeat(129))), /root key/)
  assert.throws(() => author([], "a0".repeat(33), put("")), /actor hex/)
})

test("refuse edits and histories outside the profile", () => {
  const one = author([], "aa", put("a💡"))
  for (const bad of [
    put(""), put("", "m"), splice(0, 0, "x", "m"), splice(3, 0, "x"), splice(-1, 0, "x"), splice(0.5, 0, "x"), splice("0", 0, "x"),
    // A deletion past the end fails as a whole instead of stopping there.
    splice(0, 3, "x"), splice(2, 1, ""), splice(0, -1, ""), splice(0, 0.5, ""), splice(0, undefined, ""), splice(0, 1, undefined),
    splice(0, 0, "\ud83d"), splice(0, 0, ["x"]), splice(0, 0, { str: "x" }), ["splice", ["t"], 0, 1], ["splice", ["t"], 0, 1, "", ""],
    ["splice", "t", 0, 0, "x"], ["splice", ["t", 0], 0, 0, "x"], ["splice", [], 0, 0, "x"], ["splice"], ["del", ["t"]],
    ["insert", ["t", 0], { str: "x" }], ["put", ["t", 0], { str: "x" }], ["mark", ["t"], 0, 1, "b", { bool: true }, "none"],
  ]) assert.throws(() => textEdit(one, "aa", bad), /^Error: expected/, JSON.stringify(bad))
  for (const bad of [
    put("\ud83d"), put(1), put("", ""), put("", "\udca1"), put("", 0), ["put", ["t"]], ["put", ["t"], null], ["put", ["t"], { str: "" }],
    ["put", ["t"], { text: "", str: "" }], ["put", ["t"], { text: "" }, 1], splice(0, 0, ""), splice(0, 0, "x"),
  ]) assert.throws(() => textEdit([], "aa", bad), /^Error: expected/, JSON.stringify(bad))
  for (const actor of ["", "A0", "a", undefined]) assert.throws(() => textEdit([], actor, put("")), /actor hex/)

  const two = author(one, "aa", splice(0, 1, "b"))
  assert.throws(() => observe([...two].reverse()), /dependency order/)
  assert.throws(() => observe([...two, two[1]]), /dependency order/)
  assert.throws(() => observe(join(two, author(one, "aa", splice(0, 1, "c")))), /actor forks/)
  assert.throws(() => observe(join(one, author([], "bb", put("")))), /single text/)
  // Counter 3 is taken by the last scalar of the base, although the base starts at 1.
  assert.throws(() => observe([...one, { ...two[1], start: 3 }]), /above every dependency/)
})
