import assert from "node:assert/strict"
import test from "node:test"
import { changeBody, chunk } from "../runner/format.js"
import { textCut, textEdit } from "../runner/text-model.js"
import { textVectors } from "../runner/text-vectors.js"

const vectors = textVectors(42)
const find = id => vectors.find(v => v.id === id)
const scalars = text => Array.from(text)

// A reading of the vectors that shares no code with the model. Insertions form
// a tree: each hangs from the one before it in its author's view. Read a node,
// then its children from the greatest operation ID down. Deleted nodes are not
// shown, but their children are. Each rule can be replaced with a wrong one.
const byActor = (a, b) => a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0
const order = (a, b) => a.counter - b.counter || byActor(a, b)
const rules = {
  order,
  offset: (shown, index) => index,
  anchor: (shown, all, index) => shown[index - 1],
  parent: op => op.anchor,
  chain: previous => previous,
  counter: history => Math.max(0, ...history.flatMap(tx => tx.ops.map(op => op.counter))),
  insertFirst: true, keepEqual: true, keepOrphans: true,
}

function read(history, rule) {
  const ops = history.flatMap(tx => tx.ops), children = new Map()
  const deleted = new Set(ops.flatMap(op => op.target ?? []))
  for (const op of ops.filter(op => op.char !== undefined)) {
    const parent = rule.parent(op, deleted)
    children.set(parent, [...children.get(parent) ?? [], op])
  }
  const all = [], stack = [undefined]
  while (stack.length) {
    const node = stack.pop()
    if (node) all.push(node)
    if (!node || rule.keepOrphans || !deleted.has(node)) stack.push(...(children.get(node) ?? []).sort(rule.order))
  }
  return { all, shown: all.filter(op => !deleted.has(op)) }
}
const text = (history, rule = rules) => read(history, rule).shown.map(op => op.char).join("")

function author(history, actor, [index, count, insert], rule) {
  const { all, shown } = read(history, rule)
  const from = rule.offset(shown, index), to = rule.offset(shown, index + count)
  const targets = shown.slice(from, to)
  if (!targets.length && !insert) return history
  if (!rule.keepEqual && targets.map(op => op.char).join("") === insert) return history
  let counter = rule.counter(history, actor), anchor = rule.anchor(shown, all, from, targets)
  const first = anchor
  const inserts = () => scalars(insert).map(char => {
    const op = { actor, counter: ++counter, anchor, char }
    anchor = rule.chain(op, first)
    return op
  })
  const deletes = () => targets.map(target => ({ actor, counter: ++counter, target }))
  const ops = rule.insertFirst ? [...inserts(), ...deletes()] : [...deletes(), ...inserts()]
  return [...history, { actor, ops }]
}

// Every view in which someone authors or joins, as [actor, edits, history].
function play(v, rule = rules, strict = false) {
  const splice = (history, actor, ...edits) => edits.reduce((h, edit) => {
    const [action, path, index, count, insert] = edit
    assert.deepEqual([edit.length, action, path], [5, "splice", [v.key]])
    if (strict) {
      const { length } = read(h, rule).shown
      assert.ok([index, count].every(Number.isInteger) && index >= 0 && count >= 0 && index + count <= length, `${v.id}: ${edit}`)
      assert.ok(insert.isWellFormed())
    }
    return author(h, actor, [index, count, insert], rule)
  }, history)
  const join = (a, b) => [...a, ...b.filter(tx => !a.includes(tx))]
  const [bb, bc] = [v.leftActor ?? "bb", v.rightActor ?? "bc"]
  const made = [{ actor: "aa", ops: [{ actor: "aa", counter: 1 }] }]
  let anchor
  for (const [i, char] of scalars(v.initial).entries()) made[0].ops.push(anchor = { actor: "aa", counter: i + 2, anchor, char })
  const base = splice(made, "aa", ...v.prefix)
  const left = splice(base, bb, ...v.left), right = splice(base, bc, ...v.right)
  const joined = join(left, right), next = splice(joined, bb, v.next), late = splice(right, bc, v.late)
  const met = join(late, next), last = splice(met, bc, v.last), fresh = splice(last, bb, v.fresh)
  return { base, left, right, joined, next, late, met, last, fresh }
}
const milestones = (v, rule = rules) => Object.values(play(v, rule)).map(history => text(history, rule))

const bulb = "\u{1f4a1}", clef = "\u{1d11e}", han = "\u6f22"
const woman = "\u{1f469}", laptop = "\u{1f4bb}", [G, B, F] = ["\u{1f1ec}", "\u{1f1e7}", "\u{1f1eb}"]
const dashes = "-".repeat(57) + "z"

// Worked by hand from the edits, in this order: base, left alone, right alone,
// those two joined, next, late on the right branch, next and late joined, last
// and fresh.
const expected = {
  "forward-runs": ["[]", "[cat]", "[dog]", "[dogcat]", "[dogCat]", "[dogs]", "[dogsCat]", "[dogskat]", "[dogat]"],
  "backward-runs": ["[]", "[cat]", "[dog]", "[dcoagt]", "[dcOagt]", "[Dog]", "[DcOagt]", "[Dgt]", "[Digt]"],
  "published-run": ["[]", "[].", "[he]", "[he].", "[he!!].", "[hello]", "[he!!llo].", "[he!! llo].", "[hello]."],
  "replace-words": ["[old]", "[cat]", "[dog]", "[dogcat]", "[old]", "[dogs]", "[olds]", "[older]", ""],
  "replace-same": ["[x]", "[x]", "[x]", "[xx]", "[x]", "[x!]", "[!x]", "[xx]", "[xx]"],
  "typed-inside": ["[old]", "[new]", "[o!ld]?", "[new!]?", "[news!]?", "[!ld]?", "[news!]?", "[news]?", "[news"],
  replaced: ["[x]", "[A]", "[Bx]", "[BA]", "[B-A]", "[B]", "[B-A]", "[B-C]", "[-C]"],
  "deleted-then-typed": ["[x]", "[A]", "[Bx]", "[AB]", "[A-B]", "[Cx]", "[CA-]", "[CA+]", "[+]"],
  "equal-delete-0": ["xx", "xx", "x", "xx", "?x", "!x", "?!x", "?!", "?"],
  "equal-delete-1": ["xx", "xx", "x", "x", "?", "!x", "?!", "?x!", "?x"],
  "equal-greater-0": ["xx", "xx", "x!x", "x!x", "x?x", "x!", "x?", "?", "?y"].map(s => s.replaceAll("x", bulb)),
  "equal-greater-1": ["xx", "xx", "x!x", "x!x", "x?x", "x!", "x?x", "?x", "?xy"].map(s => s.replaceAll("x", bulb)),
  "equal-lesser-0": ["xx", "xx", "x!x", "x!x", "x?x", "x!", "x?", "?", "?y"].map(s => s.replaceAll("x", "\u0301")),
  "equal-lesser-1": ["xx", "xx", "x!x", "xx!", "x?!", "x!", "x?!", "x!", "x!y"].map(s => s.replaceAll("x", "\u0301")),
  "hidden-anchor": ["[x]", "[A]", "[x!].", "[A!].", "[A?!].", "[!].", "[A?!].", "[A?H].", "[H]."],
  emptied: ["ab", "", "ab", "", "N", "ab!", "N!", "N-!", ""],
  "typed-and-erased": ["[]", "[A]", "[B]", "[AB]", "[A?B]", "[CB]", "[A?CB]", "[B]", "[]"],
  "overlapping-deletes": ["abcdefgh", "afgh", "abch", "ah", "aNh", "abcLh", "aNLh", "aNh", "abcdefgh"],
  "counter-9-10": ["abcdefg", "abcLdefg.", "abcRdefg", "abcLRdefg.", "abcLrdefg.", "abcRSdefg", "abcLrSdefg.", "abcLdefg.", "abcdefg."],
  "counter-63-64": ["abc~", "abcL~.", "abcR~", "abcLR~.", "abcLr~.", "abcRS~", "abcLrS~.", "abcL~.", "abc~."].map(s => s.replace("~", dashes)),
  astral: [
    `a${bulb}b${bulb}c`, `a${bulb}${han}${bulb}c`, `a${bulb}b${bulb}${clef}c`, `a${bulb}${han}${bulb}${clef}c`,
    `a${bulb}${han}${clef}c`, `a${bulb}b${bulb}${clef}`, `a${bulb}${han}${clef}`, `a${bulb}${han}${clef}`, `a${bulb}${han}${clef}c`,
  ],
  spellings: [
    "e\u0301\u00e9", "e\u0301e\u0301", "e\u0301\u00e9", "e\u0301e\u0301\u00e9", "e\u0301e\u00e9", "e\u00e9", "ee\u00e9", "e\u00e9\u00e9", "e\u0301\u00e9\u00e9",
  ],
  joiners: [
    woman + laptop + G + B, `${woman}\u200d${laptop}${G}${B}`, woman + laptop + F + G + B, `${woman}\u200d${laptop}${F}${G}${B}`,
    `${woman}\u200d${F}${G}${B}`, `${woman}x${laptop}${F}${G}${B}`, `${woman}x\u200d${F}${G}${B}`, `${woman}x\u200d${F}${B}`, `${woman}\u200d${F}${B}`,
  ],
  "exact-scalars": [
    "\ufeff\0\ufffc\r\n", "\ufeff\0\ufffc\r\ufffc\n", "\ufeff\0\ufffc\r\n", "\ufeff\0\ufffc\r\ufffc\n", "\0\ufffc\r\ufffc\n",
    "\ufeff\0\ufeff\ufffc\r\n", "\0\ufeff\ufffc\r\ufffc\n", "\0\ufeff\ufffc\r\ufffc", "\ufeff\0\ufeff\ufffc\r\ufffc",
  ],
  "no-ops": ["", "ab", "cd", "cdab", "cdab", "", "ab", "ab", "ab!"],
  "both-ends": ["ab", "<ab1", "{ab>", "{<ab1>", "{<ab1>E", "{ab>F", "{<ab1>FE", "", "12345678"],
  "edited-base": ["Jay world", "Jay, world", "Jay all", "Jay, all", "Jay, us", "Jay all!", "Jay, us!", "Jay us!", "Jay you!"],
}

test("hand-worked texts at every join and edit", () => {
  for (const [id, texts] of Object.entries(expected)) assert.deepEqual(milestones(find(id)), texts, id)
  const other = vectors.map(v => v.id).filter(id => !Object.hasOwn(expected, id))
  assert.deepEqual(other, ["size-256", "size-257", "seeded-42"])
})

test("edits are in bounds for their author and stay small", () => {
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const v of vectors) {
    const { fresh } = play(v, rules, true)
    assert.ok(fresh.length <= 64 && fresh.flatMap(tx => tx.ops).length <= 512, v.id)
    // JavaScript edits the wrong text if a key contains a slash (automerge#1740).
    assert.ok(v.key && v.key.isWellFormed() && v.initial.isWellFormed() && !v.key.includes("/"), v.id)
    assert.deepEqual(Object.keys(v).slice(0, 10), ["id", "key", "initial", "prefix", "left", "right", "next", "late", "last", "fresh"])
    if (v.id.startsWith("size-")) continue
    for (const [, , , count, insert] of [...v.prefix, ...v.left, ...v.right, v.next, v.late, v.last, v.fresh]) {
      assert.ok(count <= 8 && scalars(insert).length <= 8, v.id)
    }
  }
})

test("equal replacements look alike until the concurrent edit arrives", () => {
  for (const id of ["delete", "greater", "lesser"]) {
    const [a, b] = [0, 1].map(i => find(`equal-${id}-${i}`))
    assert.deepEqual(a.right, b.right)
    assert.deepEqual([a.next, a.late], [b.next, b.late])
    assert.deepEqual(milestones(a).slice(0, 3), milestones(b).slice(0, 3))
    assert.notDeepEqual(milestones(a), milestones(b))
  }
})

// The canonical type-1 chunk of a creation or a paste after the last scalar.
function encoded(chars, { actor = "aa", after, deps }) {
  const start = after === undefined ? 1 : after + 1, paste = Boolean(after), first = paste ? start : 2
  const rows = chars.map((char, i) => {
    const value = Buffer.from(char)
    const elem = i ? [0, first + i - 1] : paste ? [1, after] : [null, 0]
    return { obj: [paste ? 1 : 0, 1], elem, insert: true, action: 1, meta: value.length * 16 + 6, value: value.toString("hex") }
  })
  if (!paste) rows.unshift({ key: "t", action: 4, meta: 0 })
  return chunk(1, changeBody(rows, { actor, start, deps, others: paste ? ["aa"] : [] }))
}

test("sized vectors create and paste on each side of 256 canonical bytes", () => {
  for (const size of [256, 257]) {
    const v = find(`size-${size}`), a = v.initial, [[, , , , b]] = v.left
    assert.equal(v.key, "t")
    assert.equal(encoded(scalars(a), {}).length, size)
    assert.equal(encoded(scalars(b), { actor: "bb", after: a.length + 1, deps: ["00".repeat(32)] }).length, size)
    const end = b.slice(2)
    assert.deepEqual(milestones(v), [
      a, a + b, a + "1", a + "1" + b, a + "2" + end, a + "13", a + "23" + end, a.slice(0, -2) + end, a.slice(0, -2) + "4" + end,
    ])
  }
})

test("seeded texts follow from array splices and one comparison", () => {
  const firsts = new Set(), keys = new Set()
  for (let seed = 0; seed < 100; seed++) {
    const v = textVectors(seed).at(-1), { key, initial, prefix, left: [left], right: [right], next, late, last, fresh } = v
    assert.equal(v.id, `seeded-${seed}`)
    assert.match(key, /^\ufeff~[0-9a-f]{8}$/)
    keys.add(key)
    const splice = (chars, ...edits) => edits.reduce((c, [, path, at, count, insert]) => {
      assert.deepEqual(path, [key])
      return c.toSpliced(at, count, ...scalars(insert))
    }, chars)
    const base = splice(scalars(initial), ...prefix), gap = left[2]
    assert.equal(right[2], gap)
    // Both start at one counter, so the run by bc comes first. Those of next
    // and late share an anchor too, and bc again wins if the counters are equal.
    const joined = splice(splice(base, left), right), more = splice(joined, next)
    const size = ([, , , count, insert]) => count + scalars(insert).length
    const lateFirst = size(right) >= size(left), at = gap + scalars(right[4]).length
    firsts.add(lateFirst)
    const met = more.toSpliced(at + (lateFirst ? 0 : scalars(next[4]).length), 0, ...scalars(late[4]))
    const ended = splice(met, last)
    assert.deepEqual(milestones(v), [
      base, splice(base, left), splice(base, right), joined, more, splice(base, right, late), met, ended, splice(ended, fresh),
    ].map(chars => chars.join("")), v.id)
    play(v, rules, true)
  }
  assert.deepEqual([firsts.size, keys.size], [2, 100])
})

test("vectors are reproducible over the 31-bit domain and only one depends on the seed", () => {
  assert.deepEqual(textVectors(42), vectors)
  assert.deepEqual(textVectors(0).slice(0, -1), vectors.slice(0, -1))
  assert.equal(textVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => textVectors(seed), RangeError)
})

test("only an edit that does something makes a change", () => {
  const counts = Object.values(play(find("no-ops"))).map(history => history.length)
  assert.deepEqual(counts, [1, 2, 2, 3, 3, 3, 4, 4, 5])
  for (const v of vectors.filter(v => v.id !== "no-ops")) {
    assert.equal(play(v).fresh.length, 5 + v.prefix.length + v.left.length + v.right.length, v.id)
  }
})

// Each wrong rule, with vectors whose text alone must expose it.
const utf16 = (shown, index) => {
  let units = 0
  const at = shown.findIndex(op => (units += op.char.length) > index)
  return at < 0 ? shown.length : at
}
const unhidden = ({ anchor }, deleted) => {
  while (deleted.has(anchor)) anchor = anchor.anchor
  return anchor
}
for (const [name, rule, ids] of [
  ["UTF-16 positions", { offset: utf16 }, ["equal-greater-0", "astral", "joiners"]],
  ["ascending siblings", { order: (a, b) => -order(a, b) }, ["forward-runs", "both-ends"]],
  ["actor before counter", { order: (a, b) => byActor(a, b) || order(a, b) }, ["backward-runs", "counter-9-10", "counter-63-64"]],
  ["counters compared as text", { order: (a, b) => byActor({ actor: `${a.counter}` }, { actor: `${b.counter}` }) || order(a, b) }, ["counter-9-10"]],
  ["longer actors first", { order: (a, b) => a.counter - b.counter || a.actor.length - b.actor.length || order(a, b) }, ["published-run"]],
  ["an actor below its own prefix", { order: (a, b) => a.counter - b.counter || byActor({ actor: a.actor + "~" }, { actor: b.actor + "~" }) }, ["spellings"]],
  ["descendants of deleted text dropped", { keepOrphans: false }, ["hidden-anchor", "emptied", "typed-inside"]],
  ["descendants of deleted text moved up", { parent: unhidden }, ["hidden-anchor", "emptied"]],
  ["gap after the last deleted scalar", { anchor: (shown, all, index) => all[(index < shown.length ? all.indexOf(shown[index]) : all.length) - 1] }, ["hidden-anchor", "emptied"]],
  ["new text after the text it replaces", { anchor: (shown, all, index, targets) => targets.at(-1) ?? shown[index - 1] }, ["typed-inside"]],
  ["deletions numbered first", { insertFirst: false }, ["replaced", "equal-greater-1"]],
  ["equal replacements dropped", { keepEqual: false }, ["replace-same", "equal-delete-0"]],
  ["every scalar names the gap", { chain: (previous, first) => first }, ["forward-runs", "published-run"]],
  ["counters ignore deletions", { counter: history => Math.max(...history.flatMap(tx => tx.ops.filter(op => !op.target).map(op => op.counter))) }, ["deleted-then-typed"]],
  ["next counter after the last change's first operation", { counter: history => Math.max(...history.map(tx => tx.ops[0].counter)) }, ["typed-and-erased"]],
  ["next counter after the author's own", { counter: (history, actor) => rules.counter(history.filter(tx => ["aa", actor].includes(tx.actor))) }, ["published-run"]],
]) test(`texts expose: ${name}`, () => {
  for (const id of ids) assert.notDeepEqual(milestones(find(id), { ...rules, ...rule }), milestones(find(id)), id)
})

test("the scoring model agrees with the tree on every scalar, anchor and deletion target", () => {
  const id = op => op ? `${op.counter}@${op.actor}` : "_head"
  for (const v of vectors) {
    const a = v.leftActor ?? "bb", b = v.rightActor ?? "bc"
    const edit = (h, who, edits) => edits.reduce((past, e) => textEdit(past, who, e), h)
    const base = edit(textEdit([], "aa", ["put", [v.key], { text: v.initial }]), "aa", v.prefix)
    const left = edit(base, a, v.left), right = edit(base, b, v.right)
    const joined = [...left, ...right.slice(base.length)]
    const next = textEdit(joined, a, v.next), late = textEdit(right, b, v.late)
    const met = [...late, ...left.slice(base.length), ...next.slice(joined.length)]
    const last = textEdit(met, b, v.last), fresh = textEdit(last, a, v.fresh)
    const tree = play(v)
    for (const [label, history] of Object.entries({ base, left, right, joined, next, late, met, last, fresh })) {
      const expected = tree[label], message = `${v.id}:${label}`
      assert.equal(textCut(history).observation.state[v.key].text, text(expected), message)
      assert.deepEqual(history.map(tx => tx.ops.map(op => [op.id, op.elem, op.value?.str])),
        expected.map(tx => tx.ops.map(op => [id(op), op.target ? id(op.target) : op.char !== undefined ? id(op.anchor) : undefined, op.char])), message)
    }
  }
})
