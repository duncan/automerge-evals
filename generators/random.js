// Fixed 32-bit LCG. Every edit addresses a container from the common ancestor.
export function generate(seed, { disjoint = false } = {}) {
  let state = seed
  function pick(items) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return items[Math.floor((state / 4294967296) * items.length)]
  }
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
    source: "generators/random.js v1",
    basis: "invariant",
    requires: capabilities.map((x) => x + "@1"),
    steps,
  }
}
