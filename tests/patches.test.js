import { test } from "node:test"
import assert from "node:assert/strict"
import { Difference, execute } from "../runner/evaluate.js"
import { comparePatched } from "../runner/patches.js"
import { read, root, validate, validateScenario } from "../runner/schema.js"
import { generate } from "../generators/random.js"

const text = (value) => ({ state: { t: { text: value } } })
const patched = (before, after, patches, unit = "scalar") => comparePatched({ unit, patches }, before, after, "x")
const scenario = (...steps) => ({
  format: 1, id: "x", description: "x", category: "persistence", basis: "invariant", source: "test",
  steps: [{ op: "create", doc: "a", actor: "aa" }, ...steps],
})
const edit = { op: "edit", doc: "a", do: [["put", ["k"], { int: "1" }]] }
const check = (as, fields) => ({ op: "check", doc: "a", as, ...fields })

test("patches of every kind turn one observation into the next", () => {
  const before = { state: { n: { counter: "1" }, gone: { bool: true }, l: { list: [{ int: "1" }, { int: "2" }, { int: "3" }] } } }
  const after = { state: { n: { counter: "3" }, m: { map: { "a/b": { str: "x" } } }, l: { list: [{ int: "9" }, { map: {} }] } } }
  const patches = [
    ["inc", ["n"], "2"],
    ["del", ["gone"]],
    ["put", ["m"], { map: {} }],
    ["put", ["m", "a/b"], { str: "x" }],
    ["del", ["l", 1], 2],
    ["put", ["l", 0], { int: "9" }],
    ["insert", ["l", 1], [{ map: {} }]],
  ]
  validate("patches", { unit: "scalar", patches })
  patched(before, after, patches)
  // Every patch matters, and so does their order.
  for (const i of patches.keys()) assert.throws(() => patched(before, after, patches.toSpliced(i, 1)), Difference)
  assert.throws(() => patched(before, after, patches.toReversed()), Difference)
})

test("text patches count the unit that the implementation declares", () => {
  const insert = (index) => [["splice", ["t"], index, "!", {}]]
  patched(text("💡b"), text("💡!b"), insert(1))
  patched(text("💡b"), text("💡!b"), insert(2), "utf16")
  assert.throws(() => patched(text("💡b"), text("💡!b"), insert(1), "utf16"), Difference)
  patched(text("a💡b"), text("ab"), [["del", ["t", 1], 2]], "utf16")
})

test("UTF-8 patches count every byte of a character and of a block marker", () => {
  const block = { type: { str: "p" } }
  const spans = (...parts) => ({ state: { t: { text: parts.map((p) => p.text ?? "\ufffc").join("") } }, spans: { "/t": parts } })
  patched(text("é漢b"), text("é漢!b"), [["splice", ["t"], 5, "!", {}]], "utf8")
  patched(text("é漢b"), text("éb"), [["del", ["t", 2], 3]], "utf8")
  const insert = [["insert", ["t", 2], [{ map: {} }]], ["put", ["t", 2, "type"], { str: "p" }], ["splice", ["t"], 5, "!", {}]]
  patched(spans({ text: "éb" }), spans({ text: "é" }, { block }, { text: "!b" }), insert, "utf8")
  patched(spans({ block }, { text: "b" }), spans({ text: "b" }), [["del", ["t", 0], 3]], "utf8")
  // A patch that takes only some of the bytes is wrong, even if no visible character is missing.
  for (const count of [1, 2])
    assert.throws(() => patched(spans({ block }, { text: "b" }), spans({ text: "b" }), [["del", ["t", 0], count]], "utf8"), Difference)
  assert.throws(() => patched(text("éb"), text("b"), [["del", ["t", 0], 1]], "utf8"), Difference)
  assert.throws(() => patched(text("éb"), text("é!b"), [["splice", ["t"], 1, "!", {}]], "utf8"), Difference)
})

test("marks convert from the document's unit to the unit of its patches", () => {
  const bold = { bool: true }
  const marks = (start, end) => ({ ...text("é💡b"), marks: { "/t": [{ name: "bold", start, end, value: bold }] } })
  const mark = (start, end) => [["mark", ["t"], [{ name: "bold", start, end, value: bold }]]]
  const run = (unit, counted, after, patches) =>
    comparePatched({ unit, patches }, { ...text("é💡b"), marks: {} }, after, "x", counted)
  run("utf8", "utf8", marks(2, 6), mark(2, 6))
  run("utf16", "utf8", marks(2, 6), mark(1, 3))
  run("scalar", "utf16", marks(1, 3), mark(1, 2))
  assert.throws(() => run("utf16", "utf8", marks(2, 6), mark(2, 6)), Difference)
})

test("patch replay keeps canonically equivalent mark names distinct", () => {
  const diagnostic = validateScenario(read(root + "adapters/swift/diagnostics/patch-unicode-mark-names.json"))
  const after = diagnostic.steps.find((step) => step.as === "marked").expect
  const before = { state: {}, marks: {} }
  const put = ["put", ["t"], { text: "" }]
  const splice = (marks) => ["splice", ["t"], 0, "x", marks]
  const nfc = "\u00e9", nfd = "e\u0301"
  const one = { int: "1" }, two = { int: "2" }
  patched(before, after, [put, splice({ [nfc]: one, [nfd]: two })])
  patched(before, after, [put, splice({ [nfd]: two }),
    ["mark", ["t"], [{ name: nfc, start: 0, end: 1, value: one }]],
  ])
  for (const marks of [{ [nfc]: two }, { [nfd]: one }, { [nfc]: one }, { [nfd]: two }, { [nfc]: two, [nfd]: one }])
    assert.throws(() => patched(before, after, [put, splice(marks)]), Difference)
})

test("patches carry marks and blocks when an observation shows them", () => {
  const before = { state: { t: { text: "💡bc" } }, marks: { "/t": [{ name: "bold", start: 1, end: 2, value: { bool: true } }] }, spans: undefined }
  const spans = [{ text: "💡" }, { text: "bc", marks: { bold: { bool: true } } }, { block: { type: { str: "p" } } }]
  const after = { state: { t: { text: "💡bc\ufffc" } }, spans: { "/t": spans } }
  const mark = (value) => ["mark", ["t"], [{ name: "bold", start: 2, end: 4, value }]]
  const block = [["insert", ["t", 4], [{ map: {} }]], ["put", ["t", 4, "type"], { str: "p" }]]
  patched(before, after, [mark({ bool: true }), ...block], "utf16")
  assert.throws(() => patched(before, after, block, "utf16"), Difference)
  assert.throws(() => patched(before, after, [mark({ null: null }), ...block], "utf16"), Difference)
})

test("a patch that does not fit is a difference, not a crash", () => {
  for (const patch of [
    ["del", ["t", 0], 4],
    ["splice", ["t"], 4, "x", {}],
    ["put", ["missing", "k"], { int: "1" }],
    ["del", ["missing"]],
    ["inc", ["t"], "1"],
    ["mark", ["t"], [{ name: "bold", start: 0, end: 9, value: { bool: true } }]],
  ])
    assert.throws(() => patched(text("abc"), text("abc"), [patch]), (e) => e instanceof Difference && e.path === "x/0")
})

test("a step that leaves the heads unchanged must not emit patches", () => {
  const before = { state: { n: { int: "5" } }, heads: ["aa"] }
  const after = { state: { n: { int: "5" } }, heads: ["aa"] }
  const next = { state: { n: { int: "5" } }, heads: ["bb"] }
  const roundTrip = [["put", ["n"], { int: "0" }], ["put", ["n"], { int: "5" }]]
  patched(before, after, [])
  patched(before, next, roundTrip)
  assert.throws(
    () => patched(before, after, roundTrip),
    (e) => e instanceof Difference && e.path === "x/length" && e.expected === 0 && e.actual === 2,
  )
})

test("unchanged heads still expose a wrong result before the patch count", () => {
  const observation = { state: { n: { int: "5" } }, heads: ["aa"] }
  const patches = [["put", ["n"], { int: "0" }], ["put", ["n"], { int: "0" }]]
  assert.throws(
    () => patched(observation, observation, patches),
    (e) => e instanceof Difference && e.path === "x/state/n/int" && e.expected === "5" && e.actual === "0",
  )
})

test("steps that report patches must name what the document held before", () => {
  const b = [{ op: "fork", doc: "b", actor: "bb", from: "a" }, { ...edit, doc: "b" }]
  const merge = { op: "merge", doc: "a", from: "b", patches: "one" }
  assert.deepEqual(validateScenario(scenario(...b, check("one"), merge)).requires, ["core@1", "patches@1"])
  for (const steps of [
    [...b, merge],
    [...b, check("one"), edit, merge],
    [...b, { ...check("one"), doc: "b" }, merge],
    [...b, check("one"), merge, merge],
    [edit, check("one"), { op: "diff", doc: "a", before: "one", after: "two", as: "d" }],
  ])
    assert.throws(() => validateScenario(scenario(...steps)))
})

test("saved pieces need incremental@1 only when they are used as pieces", () => {
  const save = { op: "save", doc: "a", as: "full" }
  const piece = { op: "saveIncremental", doc: "a", as: "piece" }
  const load = (fields) => ({ op: "load", doc: "b", actor: "bb", ...fields })
  const needs = (...steps) => validateScenario(scenario(edit, save, ...steps, check("end", { expect: { changeCount: 1 } }))).requires.includes("incremental@1")
  assert.equal(needs(load({ data: "full" })), false)
  assert.equal(needs(load({ data: "full", drop: 1 })), true)
  assert.equal(needs(piece), true)
  for (const data of ["missing", ["full", "missing"], []]) assert.throws(() => needs(load({ data })))
})

test("the runner joins and cuts saved pieces", async () => {
  const sent = []
  const replies = { save: "aabb", saveIncremental: ["ccdd", null] }
  const adapter = {
    send: async (request) => {
      sent.push(request)
      if (request.op === "save") return replies.save
      if (request.op === "saveIncremental") return replies.saveIncremental.shift()
      return null
    },
  }
  const run = (...steps) => execute({ steps: [{ op: "create", doc: "a", actor: "aa" }, ...steps], requires: [] }, adapter, adapter, { observations: {} })
  const saves = [
    { op: "save", doc: "a", as: "full" },
    { op: "saveIncremental", doc: "a", as: "one", quiet: false },
    { op: "saveIncremental", doc: "a", as: "none", quiet: true },
  ]
  const load = (data, fields) => ({ op: "loadIncremental", doc: "a", data, ...fields })
  await run(...saves, load(["full", "one", "none"]), load(["full", "one"], { drop: 1 }), load("one"), load("none"))
  // There is nothing to load from a save that had nothing new.
  assert.deepEqual(sent.filter((r) => r.op === "loadIncremental").map((r) => r.data), ["aabbccdd", "aabbcc", "ccdd"])
  await assert.rejects(run(saves[0], load("full", { drop: 2 })), Difference)
  replies.saveIncremental = ["ccdd"]
  await assert.rejects(run(saves[2]), Difference)
})

test("the patches profile checks merges and both directions between versions", () => {
  const seen = new Set()
  for (let seed = 0; seed < 60; seed++) {
    const s = validateScenario(generate(seed, { profile: "patches" }))
    assert.ok(s.requires.includes("patches@1") && s.category === "patches")
    for (const c of ["conflicts@1", "marks@1", "spans@1"]) if (s.requires.includes(c)) seen.add(c)
    if (!s.requires.includes("conflicts@1")) seen.add("no conflicts")
    const order = s.steps.filter((x) => x.op === "check").map((x) => x.as)
    for (const { op, patches, before, after } of s.steps) {
      if (patches) seen.add(op)
      if (op === "diff") seen.add(order.indexOf(before) < order.indexOf(after) ? "forward" : "back")
    }
  }
  assert.deepEqual([...seen].sort(), ["apply", "back", "conflicts@1", "forward", "marks@1", "merge", "no conflicts", "spans@1"])
})

test("the incremental profile appends, cuts and exchanges pieces", () => {
  const seen = new Set()
  for (let seed = 0; seed < 40; seed++) {
    const s = validateScenario(generate(seed, { profile: "incremental" }))
    assert.deepEqual(s.requires, ["binary@1", "core@1", "incremental@1"])
    for (const { op, data, drop, since, quiet } of s.steps) {
      if (op === "saveIncremental") seen.add((since ? "since " : "append ") + (quiet ? "nothing" : "changes"))
      if (["load", "loadIncremental", "rejectLoad"].includes(op))
        seen.add(op + (Array.isArray(data) && data.length > 1 ? " joined" : "") + (drop ? " cut" : ""))
    }
  }
  const want = ["append changes", "append nothing", "load", "load joined", "loadIncremental", "loadIncremental cut", "loadIncremental joined", "loadIncremental joined cut", "rejectLoad joined cut", "since changes", "since nothing"]
  assert.deepEqual([...seen].sort(), want.sort())
})
