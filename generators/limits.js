// Random schedules with values at the limits of what each type holds, whose results this file predicts.
// Three replicas on two implementations write, exchange and reopen them. Each writes only its own map,
// list and counter, so what a document holds follows from the latest version of each writer's part.

// - limits: values that every implementation can hold
// - wide: also numbers past 2^53, which need numeric64@1
export const LIMIT_PROFILES = ["limits", "wide"]

const SAFE = 2n ** 53n - 1n
const MIN = -(2n ** 63n)
const MAX = 2n ** 63n - 1n
const either = (numbers) => numbers.flatMap((n) => [n, -n])
// Around each number the stored form grows by a byte, or a smaller type would overflow. JavaScript 3.6.0
// reads 2^53 - 1 back as a BigInt, so only the wide profile goes that far up.
const INTS = [0n, ...either([1n, 63n, 64n, 65n, 127n, 128n, 8191n, 8192n, 2n ** 31n - 1n, 2n ** 31n, 2n ** 32n - 1n, 2n ** 32n, SAFE - 1n]), -SAFE]
const WIDE_INTS = [SAFE, ...either([SAFE + 1n, SAFE + 2n, MAX - 1n, MAX]), MIN]
const UINTS = [0n, 1n, 127n, 128n, 2n ** 32n, SAFE, SAFE + 1n, 2n ** 63n - 1n, 2n ** 63n, 2n ** 64n - 1n]
const FLOATS = [
  "0000000000000000", // 0
  "8000000000000000", // -0
  "3ff0000000000000", // 1, which must not become an integer
  "3fb999999999999a", // 0.1
  "0000000000000001", // the smallest above 0
  "000fffffffffffff", // the largest subnormal
  "7fefffffffffffff", // the largest
  "7ff0000000000000", // infinity
  "fff0000000000000", // -infinity
  "7ff8000000000000", // NaN
  "4340000000000000", // 2^53
]
// A Swift Date cannot hold every 64-bit time.
const TIMES = [0n, 1n, -1n, 253402300800000n, 8640000000000000n, -8640000000000000n]
// The lengths are where the stored length grows by a byte, and past where changes are compressed.
const STRINGS = [
  "", " ", "\0", "a\0b", "\r\n", "\u2028", "\uffff", "\u{10ffff}", "\"\\", "é", "e\u0301", "👩‍💻", "\u202eabc",
  "null", "0", "x".repeat(127), "x".repeat(128), "🍉".repeat(64), "long ".repeat(100),
]
const BYTES = ["", "00", "ff", "00".repeat(127), "ff".repeat(128), "856f4a83", "0123456789abcdef".repeat(40)]
// A Swift dictionary holds only one of two keys that Unicode treats as the same, such as both forms of é.
const KEYS = [
  "0", "-1", "a/b", "~", "~1", "/", " ", "\0", "é", "🍉", "\uffff", "constructor", "toString",
  "length", "hasOwnProperty", "k".repeat(128),
]

// JavaScript patches give the change in a counter as a number, which rounds some beyond 2^53.
// The patch-counter-rounded scenario covers it.
function rounds(before, after) {
  return Object.keys(after).some((id) => {
    const by = after[id].count - before[id].count
    return BigInt(Number(by)) !== by
  })
}

export function generateLimits(pick, profile) {
  const wide = profile === "wide"
  const steps = []
  const replicas = []
  const checkpoints = []
  let names = 0
  const name = (kind) => kind + ++names
  const add = (op, doc, fields) => steps.push({ op, doc, ...fields })
  const upTo = (n) => pick(Array.from({ length: n + 1 }, (_, i) => i))

  const ints = wide ? [...INTS, ...WIDE_INTS, ...WIDE_INTS] : INTS
  const times = wide ? [...TIMES, SAFE + 1n] : TIMES
  // Applying several increments at once adds them up first. Rust builds that check for overflow panic if
  // that sum passes 64 bits, even when the counter never does. So each wide counter keeps to one side of 0.
  const range = () => (wide ? pick([[MIN + 1n, 0n], [0n, MAX]]) : [-SAFE, SAFE - 1n])
  // JavaScript stores 0 and negative integers in a list as floats, automerge/automerge#1839. The
  // list-integer-types scenario covers it.
  function item() {
    const value = scalar()
    return !wide && value.int && BigInt(value.int) <= 0n ? { int: String(pick(ints.filter((n) => n > 0n))) } : value
  }
  function scalar() {
    const kind = pick(["int", "int", "str", "str", "bytes", "time", "null", "bool", ...(wide ? ["uint", "uint", "f64", "f64"] : [])])
    if (kind === "int") return { int: String(pick(ints)) }
    if (kind === "uint") return { uint: String(pick(UINTS)) }
    if (kind === "f64") return { f64: pick(FLOATS) }
    if (kind === "time") return { time: String(pick(times)) }
    if (kind === "str") return { str: pick(STRINGS) }
    if (kind === "bytes") return { bytes: pick(BYTES) }
    return kind === "null" ? { null: null } : { bool: pick([true, false]) }
  }
  // Text and containers that start empty, and may stay so.
  const container = () => pick([{ map: {} }, { list: [] }, { text: "" }, { text: pick(STRINGS) }])

  // Each part is replaced, never changed, so replicas and checkpoints can share it.
  function edit(r) {
    const part = { ...r.parts[r.id], version: r.parts[r.id].version + 1 }
    part.map = new Map(part.map)
    part.list = [...part.list]
    const mine = (kind, ...path) => [kind + "_" + r.id, ...path]
    const mutations = []
    for (let n = pick([1, 2, 5]); n > 0; n--) {
      const action = pick(["put", "put", "put", "container", "remove", "insert", "run", "replace", "delete", "empty", "count"])
      const key = pick(wide ? [...KEYS, "__proto__"] : KEYS)
      if (action === "put" || action === "container") {
        // JavaScript cannot read the marks of a text under a key with a slash, automerge/automerge#1740.
        const value = action === "put" || key.includes("/") ? scalar() : container()
        part.map.set(key, value)
        mutations.push(["put", mine("map", key), value])
      } else if (action === "remove" && part.map.size) {
        const old = pick([...part.map.keys()])
        part.map.delete(old)
        mutations.push(["del", mine("map", old)])
      } else if (action === "insert") {
        const index = upTo(part.list.length)
        const value = item()
        part.list.splice(index, 0, value)
        mutations.push(["insert", mine("list", index), value])
      } else if (action === "run") {
        // Equal neighbors are stored as one run.
        const index = upTo(part.list.length)
        const value = item()
        for (let i = pick([2, 3, 64, 65]); i > 0; i--) {
          part.list.splice(index, 0, value)
          mutations.push(["insert", mine("list", index), value])
        }
      } else if (action === "replace" && part.list.length) {
        const index = upTo(part.list.length - 1)
        const value = item()
        part.list[index] = value
        mutations.push(["put", mine("list", index), value])
      } else if (action === "delete" && part.list.length) {
        const index = upTo(part.list.length - 1)
        part.list.splice(index, 1)
        mutations.push(["del", mine("list", index)])
      } else if (action === "empty" && part.list.length < 20) {
        for (const _ of part.list) mutations.push(["del", mine("list", 0)])
        part.list = []
      } else {
        // Go to a limit, or by one step.
        const now = part.count
        const [least, most] = r.range
        const to = pick([least, most, 0n, now < most ? now + 1n : now - 1n, now > least ? now - 1n : now + 1n])
        const by = to - now
        // The step itself must fit too.
        if (by === 0n || (!wide && (by < -SAFE || by > SAFE - 1n))) continue
        part.count = to
        mutations.push(["inc", mine("count"), String(by)])
      }
    }
    if (!mutations.length) return
    r.parts = { ...r.parts, [r.id]: part }
    add("edit", r.doc, { do: mutations })
  }
  function stateOf(parts) {
    return Object.fromEntries(
      Object.entries(parts).flatMap(([id, { map, list, count }]) => [
        ["map_" + id, { map: Object.fromEntries(map) }],
        ["list_" + id, { list }],
        ["count_" + id, { counter: String(count) }],
      ]),
    )
  }
  function check(r, same) {
    const as = name("check")
    add("check", r.doc, { as, expect: { state: stateOf(r.parts) }, ...(same && { same }) })
    checkpoints.push({ as, parts: r.parts, docs: new Set([r.doc]) })
    return as
  }
  // Patches must carry these values too. Checkpoints are in the order in which they were made, and diffs
  // only go forward, because of the bug that patch-restored-text covers. Reading an old version directly
  // would sometimes meet automerge/automerge#1327 in Swift 0.7.2, which past-after-merge covers.
  function diff(r) {
    const known = checkpoints.filter((c) => c.docs.has(r.doc))
    if (known.length < 2) return
    const from = pick([...known.keys()].slice(1)) - 1
    const [before, after] = [known[from], pick(known.slice(from + 1))]
    if (!wide && rounds(before.parts, after.parts)) return
    add("diff", r.doc, { before: before.as, after: after.as, as: name("diff") })
  }
  function follow(from, doc) {
    for (const c of checkpoints) if (c.docs.has(from)) c.docs.add(doc)
  }
  function merge(r, from) {
    if (r.side === from.side) add("merge", r.doc, { from: from.doc })
    else {
      const as = name("changes")
      add("changes", from.doc, { as })
      add("apply", r.doc, { data: as })
    }
    r.parts = Object.fromEntries(
      Object.entries(r.parts).map(([id, part]) => [id, from.parts[id].version > part.version ? from.parts[id] : part]),
    )
    follow(from.doc, r.doc)
  }
  // Another implementation may take over the file.
  function reopen(r) {
    const same = check(r)
    const data = name("saved")
    add("save", r.doc, { as: data })
    const doc = r.id + ++names
    const side = pick([undefined, "reader"])
    add("load", doc, { actor: (0xd000 + names).toString(16), data, ...(side && { side }) })
    follow(r.doc, doc)
    Object.assign(r, { doc, side })
    check(r, same)
  }

  const parts = Object.fromEntries(["a", "b", "c"].map((id) => [id, { version: 0, map: new Map(), list: [], count: 0n }]))
  add("create", "a", { actor: "aa" })
  add("edit", "a", { do: Object.keys(parts).flatMap((id) => [["put", ["map_" + id], { map: {} }], ["put", ["list_" + id], { list: [] }], ["put", ["count_" + id], { counter: "0" }]]) })
  add("save", "a", { as: "start" })
  replicas.push({ id: "a", doc: "a", parts, range: range() })
  for (const [id, actor, side] of [["b", "bb", "reader"], ["c", "cc"]]) {
    add("load", id, { actor, data: "start", ...(side && { side }) })
    replicas.push({ id, doc: id, side, parts, range: range() })
  }
  for (const r of replicas) check(r)
  for (let i = pick([10, 15, 20]); i > 0; i--) {
    const r = pick(replicas)
    const action = pick(["edit", "edit", "edit", "edit", "merge", "merge", "reopen", "diff"])
    if (action === "edit") edit(r)
    if (action === "merge") merge(r, pick(replicas.filter((x) => x !== r)))
    if (action === "reopen") reopen(r)
    if (action === "diff") diff(r)
    else if (action !== "reopen") check(r)
  }
  const [a, b, c] = replicas
  for (const [r, from] of [[a, b], [a, c], [c, b], [c, a], [b, a]]) merge(r, from)
  const end = check(a)
  check(b, end)
  check(c, end)
  for (const r of replicas) reopen(r)
  return { category: "interop", ...(wide && { requires: ["numeric64@1"] }), steps }
}
