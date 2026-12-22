// Fixed 32-bit LCG. Its first draws barely differ between nearby seeds, so mix the seed first
// (the MurmurHash3 finalizer, which maps distinct seeds to distinct states).
function rng(seed) {
  let state = seed ^ (seed >>> 16)
  state = Math.imul(state, 0x85ebca6b)
  state = Math.imul(state ^ (state >>> 13), 0xc2b2ae35)
  state = (state ^ (state >>> 16)) >>> 0
  return function pick(items) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return items[Math.floor((state / 4294967296) * items.length)]
  }
}

function generateLegacy(seed, { disjoint = false } = {}) {
  const pick = rng(seed)
  const steps = []
  const add = (op, doc, fields = {}) => steps.push({ op, doc, ...fields })
  add("create", "a", { actor: "aa" })
  add("edit", "a", {
    do: [
      ["put", ["n"], { counter: "0" }],
      ["put", ["line"], { text: "→" }],
      ["put", ["items"], { list: [] }],
    ],
  })
  add("check", "a", { as: "base" })
  for (const doc of ["b", "c"]) add("fork", doc, { from: "a", actor: { b: "bb", c: "cc" }[doc] })
  let total = 0
  for (const doc of ["a", "b", "c"]) {
    const n = pick([3, 5, 7, 9])
    for (let i = 0; i < n; i++) {
      const delta = pick([-3, -1, 1, 2, 7])
      const token = doc + pick(["🍉", "é", "a", "👩‍💻", "é", "🇬🇧"])
      // Draw the same random numbers in both schedules. Disjoint writers
      // share the list, text and counter, but each owns one scalar key.
      const key = pick([0, 1, 2])
      const edit = pick([
        ["put", ["k" + (disjoint ? "abc".indexOf(doc) : key)], { str: token }],
        ["splice", ["line"], 0, 0, token],
        ["insert", ["items", 0], { str: token }],
      ])
      total += delta
      add("edit", doc, { do: [edit, ["inc", ["n"], String(delta)]] })
    }
  }
  add("fork", "reverse", { from: "a", actor: "dd" })
  for (const from of ["b", "c"]) add("merge", "a", { from })
  add("check", "a", { as: "joined", expect: { headCount: 3 } })
  for (const from of ["c", "b"]) add("merge", "reverse", { from })
  add("check", "reverse", { as: "reversed", same: "joined" })
  add("merge", "a", { from: "b" })
  add("check", "a", { as: "again", same: "joined" })
  add("save", "a", { as: "bytes" })
  add("load", "foreign", { actor: "ee", side: "reader", data: "bytes" })
  add("check", "foreign", { as: "persisted", same: "joined" })
  add("check", "foreign", { as: "past", at: "base", same: "base" })
  add("changes", "a", { as: "all" })
  add("create", "fresh", { actor: "ff", side: "reader" })
  for (const key of ["once", "twice"]) {
    add("apply", "fresh", { data: "all" })
    add("check", "fresh", { as: key, same: "joined" })
  }
  // Project the document down to the independently modelled counter.
  add("edit", "fresh", { do: ["items", "line", "k0", "k1", "k2"].map((k) => ["del", [k]]) })
  add("check", "fresh", { as: "total", expect: { state: { n: { counter: String(total) } } } })
  add("save", "fresh", { as: "return" })
  add("load", "back", { actor: "abcd", data: "return" })
  add("check", "back", { as: "returned", same: "total" })
  const capabilities = ["core", "text", "list", "counter", "history", "binary", "changes"]
  if (!disjoint) capabilities.push("conflicts")
  return {
    format: 1,
    id: (disjoint ? "disjoint-" : "generated-") + seed,
    category: "interop",
    seed,
    description: disjoint
      ? "Disjoint scalar keys, concurrent list, counter and text edits and mixed round trips"
      : "Three offline writers, opposite merge orders and a mixed round trip",
    source: "generators/random.js v2",
    basis: "invariant",
    requires: capabilities.map((x) => x + "@1"),
    steps,
  }
}

// Capability-tiered profiles for incremental implementation and differential oracle testing:
//   core    -> core@1 (+ conflicts@1 unless disjoint)
//   seq     -> core + list@1 + text@1 + counter@1 (mid-index inserts, deletes, replacements, splices)
//   history -> seq + history@1 (multiple historical frontiers)
//   rich    -> history + binary@1 + changes@1 + queue@1 (interop with shuffled/duplicate delivery)
export const PROFILES = ["default", "core", "seq", "history", "rich"]

export function generate(seed, { disjoint = false, profile = "default" } = {}) {
  if (!PROFILES.includes(profile)) throw Error("unknown profile " + profile)
  if (profile === "default") return generateLegacy(seed, { disjoint })

  const pick = rng(seed)
  const hasSeq = profile !== "core"
  const hasHistory = profile === "history" || profile === "rich"
  const hasWire = profile === "rich"
  const steps = []
  const add = (op, doc, fields = {}) => steps.push({ op, doc, ...fields })

  add("create", "a", { actor: "aa" })
  const initDo = [
    ["put", ["meta"], { map: {} }],
    ["put", ["meta", "tag"], { str: "v0" }],
    ["put", ["k0"], { int: "1" }],
  ]
  if (hasSeq) {
    initDo.push(
      ["put", ["n"], { counter: "0" }],
      ["put", ["line"], { text: "a💡b" }],
      ["put", ["items"], { list: [] }],
      ["insert", ["items", 0], { str: "init" }],
      ["insert", ["items", 1], { int: "1" }],
    )
  }
  add("edit", "a", { do: initDo })
  add("check", "a", { as: "base" })

  for (const doc of ["b", "c"]) add("fork", doc, { from: "a", actor: { b: "bb", c: "cc" }[doc] })

  let total = 0
  let totalChanges = 1
  const glyphs = ["🍉", "é", "x", "👩‍💻", "e\u0301", "🇬🇧"]
  const docKeys = { a: "k0", b: "k1", c: "k2" }

  for (const doc of ["a", "b", "c"]) {
    // Track per-replica sequential lengths and exact current map values so every edit
    // is guaranteed by construction to emit a real operation and stay in bounds.
    let listLen = 2
    let textLen = 3 // "a💡b" = 3 Unicode scalars
    const curValues = new Map([
      ["k0", '{"int":"1"}'],
      ["meta/tag", '{"str":"v0"}'],
    ])
    const n = pick([3, 4, 5, 6])
    totalChanges += n
    for (let i = 0; i < n; i++) {
      const token = doc + pick(glyphs)
      const scalarKey = disjoint ? docKeys[doc] : "k" + pick([0, 1, 2])
      const metaKey = disjoint ? "m_" + doc : "tag"
      const scalarVal = pick([
        { str: token },
        { int: String(pick([-7, -1, 0, 1, 42])) },
        { bool: pick([true, false]) },
        { null: null },
        { bytes: pick(["", "00ff", "856f4a83"]) },
      ])
      const putScalar = () => {
        let val = scalarVal
        if (curValues.get(scalarKey) === JSON.stringify(val)) {
          // Step index i guarantees a value strictly distinct from any prior assignment.
          val = { str: doc + "#" + i + ":" + token }
        }
        curValues.set(scalarKey, JSON.stringify(val))
        return ["put", [scalarKey], val]
      }
      const putMeta = () => {
        const key = "meta/" + metaKey
        let val = { str: token }
        if (curValues.get(key) === JSON.stringify(val)) {
          val = { str: doc + "#" + i + ":" + token }
        }
        curValues.set(key, JSON.stringify(val))
        return ["put", ["meta", metaKey], val]
      }
      const ops = []
      const kind = pick(
        hasSeq
          ? disjoint
            ? ["map", "meta", "list_ins", "list_del", "text_ins", "text_del"]
            : ["map", "meta", "list_ins", "list_put", "list_del", "text_ins", "text_del"]
          : ["map", "meta", "map_del"],
      )
      if (kind === "map") {
        ops.push(putScalar())
      } else if (kind === "meta") {
        ops.push(putMeta())
      } else if (kind === "map_del" && curValues.has(scalarKey)) {
        ops.push(["del", [scalarKey]])
        curValues.delete(scalarKey)
      } else if (kind === "list_ins") {
        const pos = pick(Array.from({ length: listLen + 1 }, (_, k) => k))
        // Use positive ints or strings in list inserts to stay within JS 3.6.0 safe subset.
        ops.push(["insert", ["items", pos], pick([{ str: token }, { int: String(pick([1, 2, 9])) }])])
        listLen++
      } else if (kind === "list_put" && listLen > 0) {
        const pos = pick(Array.from({ length: listLen }, (_, k) => k))
        ops.push(["put", ["items", pos], { str: token }])
      } else if (kind === "list_del" && listLen > 1) {
        const pos = pick(Array.from({ length: listLen }, (_, k) => k))
        ops.push(["del", ["items", pos]])
        listLen--
      } else if (kind === "text_ins") {
        const pos = pick(Array.from({ length: textLen + 1 }, (_, k) => k))
        const ins = pick(glyphs) + doc
        ops.push(["splice", ["line"], pos, 0, ins])
        textLen += Array.from(ins).length
      } else if (kind === "text_del" && textLen > 0) {
        const pos = pick(Array.from({ length: textLen }, (_, k) => k))
        const del = Math.min(pick([1, 2]), textLen - pos)
        ops.push(["splice", ["line"], pos, del, ""])
        textLen -= del
      } else {
        ops.push(putScalar())
      }
      if (hasSeq) {
        const delta = pick([-3, -1, 1, 2, 7])
        total += delta
        ops.push(["inc", ["n"], String(delta)])
      }
      add("edit", doc, { do: ops })
      if (hasHistory && i === 1 && doc !== "c") add("check", doc, { as: "mid_" + doc })
    }
  }

  add("fork", "reverse", { from: "a", actor: "dd" })
  for (const from of ["b", "c"]) add("merge", "a", { from })
  add("check", "a", { as: "joined", expect: { headCount: 3 } })
  for (const from of ["c", "b"]) add("merge", "reverse", { from })
  add("check", "reverse", { as: "reversed", same: "joined" })
  add("merge", "a", { from: "b" })
  add("check", "a", { as: "again", same: "joined" })

  if (hasHistory) {
    add("check", "a", { as: "past_base", at: "base", same: "base" })
    add("check", "a", { as: "past_a", at: "mid_a", same: "mid_a" })
    add("check", "a", { as: "past_b", at: "mid_b", same: "mid_b" })
  }

  if (hasWire) {
    add("save", "a", { as: "bytes" })
    add("load", "foreign", { actor: "ee", side: "reader", data: "bytes" })
    add("check", "foreign", { as: "persisted", same: "joined" })
    add("check", "foreign", { as: "foreign_base", at: "base", same: "base" })
    add("changes", "a", { as: "all", count: totalChanges })
    add("create", "fresh", { actor: "ff", side: "reader" })
    // Deliver out-of-order dependent changes first, then ONLY the remaining changes
    // (without resending [2, 1]) so dropping queued changes causes a real failure.
    const rest = [0, ...Array.from({ length: totalChanges - 3 }, (_, i) => i + 3)]
    add("apply", "fresh", { data: "all", indices: [2, 1] })
    add("apply", "fresh", { data: "all", indices: rest })
    add("check", "fresh", { as: "applied", same: "joined" })
    add("apply", "fresh", { data: "all", indices: [0, 2] })
    add("check", "fresh", { as: "idempotent", same: "joined" })
    add("edit", "fresh", {
      do: ["items", "line", "meta", "k0", "k1", "k2"].map((k) => ["del", [k]]),
    })
    add("check", "fresh", { as: "total", expect: { state: { n: { counter: String(total) } } } })
    add("save", "fresh", { as: "return" })
    add("load", "back", { actor: "abcd", data: "return" })
    add("check", "back", { as: "returned", same: "total" })
  } else if (hasSeq) {
    add("edit", "a", {
      do: ["items", "line", "meta", "k0", "k1", "k2"].map((k) => ["del", [k]]),
    })
    add("check", "a", { as: "total", expect: { state: { n: { counter: String(total) } } } })
    if (hasHistory) add("check", "a", { as: "joined_after_del", at: "joined", same: "joined" })
  } else {
    // Core-only projection check: delete all keys and verify clean empty state.
    add("edit", "a", { do: ["meta", "k0", "k1", "k2"].map((k) => ["del", [k]]) })
    add("check", "a", { as: "cleared", expect: { state: {} } })
  }

  const capabilities = ["core"]
  if (hasSeq) capabilities.push("list", "text", "counter")
  if (hasHistory) capabilities.push("history")
  if (hasWire) capabilities.push("binary", "changes", "queue")
  if (!disjoint) capabilities.push("conflicts")

  return {
    format: 1,
    id: (disjoint ? "disjoint-" : "") + profile + "-" + seed,
    category: hasWire ? "interop" : "core",
    seed,
    description:
      "Generated " +
      profile +
      " schedule" +
      (disjoint ? " with disjoint scalar keys" : "") +
      " (seed " +
      seed +
      ")",
    source: "generators/random.js v3 (" + profile + ")",
    basis: "invariant",
    requires: capabilities.map((x) => x + "@1"),
    steps,
  }
}
