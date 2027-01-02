import assert from "node:assert/strict"
import test from "node:test"
import { storedChange } from "../runner/change-input.js"
import { canonicalChangeBatch } from "../runner/compressed-change-witness.js"
import { groupEdit } from "../runner/text-group-model.js"
import { groupVectors } from "../runner/text-group-vectors.js"
import { textCut, textEdit } from "../runner/text-model.js"

const vectors = groupVectors(42)
const find = id => vectors.find(v => v.id === id)
const keyOf = v => v.base[0].ops[0].key
const labels = ["next", "late", "last", "fresh"]
const groupsOf = v => [...v.left, ...v.right, ...labels.map(label => v[label])]

// A reading of the vectors that shares no code with the model. Insertions form a
// tree: read a node, then its children from the greatest ID down. Pending
// operations are part of the tree, which is walked again for every splice. Each
// rule can be replaced with one that a plausible shortcut would follow.
const byActor = (a, b) => a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0
const order = (a, b) => a.counter - b.counter || byActor(a, b)
function walk(history) {
  const ops = history.flatMap(tx => tx.ops), children = Map.groupBy(ops.filter(op => op.char !== undefined), op => op.anchor)
  const gone = new Set(ops.map(op => op.target)), shown = [], stack = [undefined]
  while (stack.length) {
    const node = stack.pop()
    if (node && !gone.has(node)) shown.push(node)
    stack.push(...(children.get(node) ?? []).sort(order))
  }
  return shown
}
const text = history => walk(history).map(op => op.char).join("")

const rules = {
  // The list of groups to write one change each, and the view for each splice.
  parts: group => [group],
  view: (history, pending) => walk([...history, pending]),
  counter: history => Math.max(...history.flatMap(tx => tx.ops.map(op => op.counter))),
  finish: ops => ops,
  keepEmpty: false,
}
function write(history, actor, group, rule) {
  for (const part of rule.parts(group, history)) {
    const first = rule.counter(history) + 1, pending = { actor, ops: [] }
    for (const [index, count, insert] of part) {
      const shown = rule.view(history, pending)
      const add = op => pending.ops.push({ actor, counter: first + pending.ops.length, ...op })
      let anchor = shown[index - 1]
      const targets = shown.slice(index, index + count)
      for (const char of insert) {
        add({ anchor, char })
        anchor = pending.ops.at(-1)
      }
      for (const target of targets) add({ target })
    }
    const ops = rule.finish(pending.ops)
    ops.forEach((op, i) => op.counter = first + i)
    if (ops.length || rule.keepEmpty) history = [...history, { actor, ops }]
  }
  return history
}

// Read the base from the rows that its builder wrote, which another test checks.
function load(base) {
  const known = new Map()
  return base.map(({ actor, start, ops }) => ({
    actor, ops: ops.map((op, i) => {
      const own = { actor, counter: start + i }
      if (op.action === "insert") Object.assign(own, { anchor: known.get(op.elem), char: op.value.str })
      if (op.action === "del") own.target = known.get(op.elem)
      known.set(op.id, own)
      return own
    }),
  }))
}
const join = (a, b) => [...a, ...b.filter(tx => !a.includes(tx))]
const bare = group => group.map(([, , ...edit]) => edit)

// Every view in which someone writes or joins.
function schedule(v, base, edit) {
  const a = v.leftActor ?? "bb", b = v.rightActor ?? "bc"
  const each = (history, actor, groups) => groups.reduce((past, group) => edit(past, actor, group), history)
  const left = each(base, a, v.left), right = each(base, b, v.right), joined = join(left, right)
  const next = edit(joined, a, v.next), late = edit(right, b, v.late), met = join(late, next)
  const last = edit(met, b, v.last), fresh = edit(last, a, v.fresh)
  return { base, left, right, joined, next, late, met, last, fresh }
}
const play = (v, rule) => schedule(v, load(v.base), (history, actor, group) => write(history, actor, bare(group), { ...rules, ...rule }))
const texts = (v, rule) => Object.values(play(v, rule)).map(text)
const model = v => schedule(v, v.base, groupEdit)
const id = op => op ? `${op.counter}@${op.actor}` : "_head"
const rows = history => history.map(tx => tx.ops.map(op => op.target ? [id(op), id(op.target)] : [id(op), op.char && id(op.anchor), op.char]))

const bulb = "\u{1f4a1}", clef = "\u{1d11e}", B = "\u{1f1e7}", e = "\u00e9", acute = "\u0301"
// Worked by hand from the edits, in this order: base, left alone, right alone,
// those two joined, next, late on the right branch, next and late joined, last
// and fresh.
const expected = {
  "direct-y": ["ab", "ayb", "azb", "azyb", "ayNb", "azMb", "aMyNb", "MyNk", "Mfk"],
  "replace-x": ["ab", "ayb", "azb", "ayzb", "azNb", "azMb", "azNMb", "zNMk", "zfk"],
  "erase-x": ["ab", "ayb", "azb", "ayzb", "azNb", "azMb", "azNMb", "zNMk", "zfk"],
  "own-survivor": ["[]", "[b]", "[B]", "[Bb]", "[Bdb]", "[By]", "[Bdyb]", "[Edb]", "[!?]"],
  "reverse-delete": ["abcd", "ad", "abRcd", "aRd", "aN", "abR", "aN", "z", "xy"],
  "concurrent-delete": ["[x]", "[CA]", "[!]", "[C!A]", "[CNA]", "[?]", "[?CNA]", "[DNEA]", "[E]"],
  "live-positions": ["abcd", "XYaZcd", "aBbcd", "XYaZBcd", "YaZBQ", "Bcd!", "YZBQ!", "YnBQ!", "wBQ!."],
  "all-empty": ["[]", "[A]", "[B]", "[BA]", "[BA]", "[BC]", "[BCA]", "[BCA]", "[DBC]"],
  "delete-type": ["[x]", "[A]", "[Bx]", "[AB]", "[AN]", "[BL]", "[ANL]", "[CL]", "[z]"],
  "inside-run": ["[]", "[abc]", "[B]", "[Babc]", "[Ba132bc]", "[Blmn]", "[Blmna132bc]", "[Blmnx32bc]", "[3c]"],
  "net-nothing": ["[x]", "[Ax]", "[BCx]", "[ABCx]", "[ABCx]", "[BCx]", "[ABCx]", "[ABCx]", "[ABCx]"],
  "mixed-delete": ["abcd", "aXZcd", "abP", "aXZP", "aXP", "aLMP", "aLMXP", "SaP", "ST"],
  "grow-and-shrink": ["ab", "f", "ghi", "fghi", "fl", "n", "fln", "o", "pq"],
  disjoint: ["abcdefgh", "AbcdefgH", "a-bcefg+h", "A-bcefgH+", "<A-bc~gH", "-bBBcefg+H", "<A-bBBc~gHH", "-bc~gH", "abcdefgh"],
  aliases: ["[abc]", "[XYc]", "[PRbc]", "[PRXYc]", "[PRXY]", "[PRs]", "[PRsXY]", "<sXY]", "<sXY].."],
  "equal-letters": ["xx", "xx", "!x", "xx!", "x?!", "x", "x?x", "?x", "x"],
  sixteen: ["0123456789", "abcdefgh89", "01234R56789", "abcdeRfgh89", "abcdeRfgh89", "789xxxxxxxx", "abcdefgh89xxxxxxxx", "abcdefgh89", "abcdef"],
  "long-input": ["bcZ", "bL", "bcR", "bLR", "b", "cRS", "S", "x", "yz"],
  "two-heads": ["[QP]", "[QL]", "[RP]", "[LR]", "[N]", "[R!]", "[N!]", "[yx]", "[yz]"],
  "counter-gap": ["[ay]", "[aL]", "[yS]", "[LS]", "[SM]", "[yT]", "[TM]", "[u]", "v"],
  "actor-prefix": ["[]", "[e]", "[d]", "[ed]", "[ef]", "[dhg]", "[efhg]", "[eig]", "[]"],
  scalars: [
    "ab", `${bulb}eb`, `a${e}${clef}`, `${bulb}e${e}${clef}`, `${bulb}ee${acute}`, `\ufffc${e}${clef}${B}`,
    `\ufffc${bulb}ee${acute}${B}`, `\0ee\u200d${acute}${B}`, `e${acute}\ufeff${B}`,
  ],
}

test("hand-worked texts at every join and edit", () => {
  for (const [name, list] of Object.entries(expected)) assert.deepEqual(texts(find(name)), list, name)
  assert.deepEqual(vectors.map(v => v.id).filter(name => !Object.hasOwn(expected, name)), ["size-256", "size-257", "seeded-42"])
})

test("the model agrees with the tree on every row, text and change boundary", () => {
  for (const v of [...vectors, ...Array.from({ length: 60 }, (_, seed) => groupVectors(seed).at(-1))]) {
    const tree = play(v), states = model(v)
    for (const [label, history] of Object.entries(states)) {
      assert.equal(textCut(history).observation.state[keyOf(v)].text, text(tree[label]), `${v.id}:${label}`)
      assert.deepEqual(history.map(tx => tx.ops.map(op => [op.id, op.elem, ...op.action === "insert" ? [op.value.str] : []])),
        rows(tree[label]).map(ops => ops.map(row => row[1] === undefined ? [row[0], undefined] : row)), `${v.id}:${label}`)
    }
  }
})

test("groups have 1 to 16 splices in bounds for the text before each", () => {
  assert.equal(new Set(vectors.map(v => v.id)).size, vectors.length)
  for (const v of [...vectors, ...Array.from({ length: 100 }, (_, seed) => groupVectors(seed).at(-1))]) {
    assert.ok(!keyOf(v).includes("/"), v.id) // automerge#1740
    play(v, {
      parts: group => {
        assert.ok(group.length >= 1 && group.length <= 16, v.id)
        return [group]
      },
    })
    schedule(v, load(v.base), (history, actor, group) => {
      const chars = Array.from(text(history))
      for (const [action, path, index, count, insert, ...rest] of group) {
        assert.deepEqual([action, path, rest], ["splice", [keyOf(v)], []])
        assert.ok(Number.isInteger(index) && Number.isInteger(count) && index >= 0 && count >= 0 && index + count <= chars.length, v.id)
        assert.ok(insert.isWellFormed())
        chars.splice(index, count, ...insert)
      }
      const after = write(history, actor, bare(group), rules)
      assert.equal(text(after), chars.join(""), v.id)
      return after
    })
    const { fresh } = model(v)
    assert.ok(fresh.length <= 16 && fresh.flatMap(tx => tx.ops).length < 300, v.id)
  }
  for (const group of groupsOf(find("sixteen"))) assert.equal(group.length, 16)
})

test("inputs are the base, with type 2 on both sides of 256 canonical bytes", () => {
  const compressed = {}
  for (const v of vectors) {
    assert.deepEqual(Object.keys(v).slice(0, 9), ["id", "base", "input", "left", "right", "next", "late", "last", "fresh"])
    const bytes = v.base.map(tx => tx.bytes)
    assert.deepEqual(canonicalChangeBatch(v.input), bytes, v.id)
    v.input.forEach((hex, i) => {
      if (hex === bytes[i]) return assert.ok(hex.length <= 512, v.id)
      assert.equal(hex, storedChange(bytes[i]))
      assert.equal(v.base[i].ops.at(-1).action, "insert")
      assert.ok(v.base[i].ops.some(op => op.action === "del"))
      compressed[v.id] = bytes[i].length / 2
    })
  }
  assert.deepEqual(compressed, { "size-256": 256, "size-257": 257 })
  for (const size of [256, 257]) {
    const v = find(`size-${size}`), { left } = model(v)
    assert.equal(left.at(-1).bytes.length / 2, size)
    const [[, , , , a]] = v.left[0], lower = v.base[1].ops.filter(op => op.action === "insert").map(op => op.value.str)
    const big = a.slice(4), small = lower.slice(4, -1).join("")
    assert.deepEqual(texts(v), [
      `[ab+${small}]`, `[AB+${big}ab+${small}]`, `[12b+${small}]`, `[12AB+${big}b+${small}]`, `<12B+${big}b+${small}]`,
      `12+${small}]`, `<12B+${big}+${small}]`, `<3${big}+${small}]`, `<3${big.slice(2)}+${small}]`,
    ])
  }
})

test("bases with a long group, two heads and a counter gap", () => {
  const [, long] = find("long-input").base
  // Right to left, so each of these deletions needs a splice of its own.
  assert.deepEqual(long.ops.slice(0, 17).map(op => [op.action, op.elem]), Array.from({ length: 17 }, (_, i) => ["del", `${21 - i}@aa`]))
  const two = find("two-heads"), heads = history => textCut(history).observation.heads
  assert.equal(heads(two.base).length, 2)
  const quiet = groupEdit(two.base, "bb", two.left[0])
  assert.equal(quiet, two.base)
  const { left, right } = model(two)
  for (const history of [left, right]) assert.deepEqual(history.at(-1).deps, heads(two.base))
  const [first, second] = find("counter-gap").base
  assert.deepEqual([first.ops.length, second.start, second.ops.map(op => op.action)], [5, 62, ["del", "insert", "insert", "del"]])
  const empty = model(find("all-empty"))
  assert.equal(empty.next, empty.joined)
  assert.equal(empty.last.length, empty.met.length)
  assert.equal(heads(empty.last).length, 2)
  assert.deepEqual([empty.fresh.at(-1).seq, empty.fresh.at(-1).start], [2, 6])
})

// Whether a single splice by this author would be the same change.
function single(v, before, { actor, ops, bytes }) {
  const insert = ops.filter(op => op.action === "insert").map(op => op.value.str).join("")
  const count = ops.filter(op => op.action === "del").length
  const size = Array.from(textCut(before).observation.state[keyOf(v)].text).length
  return Array.from({ length: Math.max(0, size - count + 1) }, (_, i) => i)
    .some(i => textEdit(before, actor, ["splice", [keyOf(v)], i, count, insert]).at(-1).bytes === bytes)
}
test("aliases are single splices, and every other vector has a group that is not", () => {
  for (const v of vectors) {
    const found = []
    schedule(v, v.base, (history, actor, group) => {
      const after = groupEdit(history, actor, group)
      if (after !== history) found.push(single(v, history, after.at(-1)))
      return after
    })
    if (v.id === "aliases") assert.ok(found.length === 8 && found.every(Boolean))
    else assert.ok(found.includes(false), v.id)
  }
})

// Each wrong rule with the vectors whose text alone exposes it, and those where
// only the rows do. The rest of the contract compares exact bytes, so either is
// enough, but a text difference is one that people would see.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const inserts = op => op.char !== undefined
// One replacement of what differs between the text before and after.
function net(group, history) {
  const before = Array.from(text(history)), after = [...before]
  for (const [index, count, insert] of group) after.splice(index, count, ...insert)
  let from = 0, tail = 0
  while (from < Math.min(before.length, after.length) && before[from] === after[from]) from++
  while (tail < Math.min(before.length, after.length) - from && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  return [[[from, before.length - from - tail, after.slice(from, after.length - tail).join("")]]]
}
// Leave out what the group itself erased. What hung from it moves up.
function tidy(ops) {
  const gone = new Set(ops.map(op => op.target).filter(target => ops.includes(target)))
  const up = op => gone.has(op) ? up(op.anchor) : op
  return ops.filter(op => !gone.has(op) && !gone.has(op.target)).map(op => inserts(op) ? Object.assign(op, { anchor: up(op.anchor) }) : op)
}
// Put each run of deletions in the order of the text.
const sorted = ops => ops.flatMap((op, i) => {
  if (inserts(op)) return [op]
  if (i && !inserts(ops[i - 1])) return []
  const end = ops.findIndex((other, j) => j > i && inserts(other))
  return ops.slice(i, end < 0 ? undefined : end).sort((a, b) => order(a.target, b.target))
})
for (const [name, rule, seen, hidden] of [
  ["a change for each splice", { parts: group => group.map(edit => [edit]) }, [], ["replace-x", "delete-type", "sixteen", "size-256", "seeded-42"]],
  ["positions from before the group", { view: history => walk(history) }, ["replace-x", "own-survivor", "live-positions", "grow-and-shrink", "seeded-42"], []],
  ["the net difference", { parts: net }, ["replace-x", "erase-x", "own-survivor", "delete-type", "net-nothing", "disjoint"], ["inside-run", "reverse-delete"]],
  ["text erased in its own group left out", { finish: tidy }, ["replace-x", "own-survivor", "net-nothing"], ["mixed-delete", "counter-gap"]],
  ["insertions before deletions", { finish: ops => [...ops.filter(inserts), ...ops.filter(op => !inserts(op))] }, ["delete-type"], ["concurrent-delete", "counter-gap"]],
  ["deletions sorted", { finish: sorted }, [], ["reverse-delete", "sixteen"]],
  ["next counter after the first operation of each later change", { counter: history => Math.max(...history.map((tx, i) => tx.ops.at(i ? 0 : -1).counter)) }, ["inside-run", "grow-and-shrink", "counter-gap"], ["erase-x", "net-nothing"]],
  ["next counter after the last operation still shown", { counter: history => Math.max(...walk(history).map(op => op.counter)) }, ["net-nothing"], ["sixteen", "counter-gap"]],
  ["a change for a group without effect", { keepEmpty: true }, [], ["all-empty", "two-heads"]],
]) test(`vectors expose: ${name}`, () => {
  const differs = v => !same(Object.values(play(v, rule)).map(rows), Object.values(play(v)).map(rows))
  for (const id of [...seen, ...hidden]) assert.ok(differs(find(id)), id)
  for (const id of seen) assert.notDeepEqual(texts(find(id), rule), texts(find(id)), id)
  for (const id of hidden) assert.deepEqual(texts(find(id), rule), texts(find(id)), id)
})

test("vectors are reproducible over the 31-bit domain and only one depends on the seed", () => {
  assert.deepEqual(groupVectors(42), vectors)
  assert.deepEqual(groupVectors(0).slice(0, -1), vectors.slice(0, -1))
  const keys = new Set(Array.from({ length: 50 }, (_, seed) => keyOf(groupVectors(seed).at(-1))))
  assert.equal(keys.size, 50)
  for (const key of keys) assert.match(key, /^\ufeff~[0-9a-f]{8}$/)
  assert.equal(groupVectors(0x7fffffff).at(-1).id, "seeded-2147483647")
  for (const seed of [-1, 0x80000000, 0.1, "42", undefined]) assert.throws(() => groupVectors(seed), RangeError)
})
