import { CONFLICT_PROFILES, generateConflicts } from "./conflicts.js"
import { CURSOR_PROFILES, generateCursors } from "./cursors.js"
import { generateIncremental, INCREMENTAL_PROFILES } from "./incremental.js"
import { generateLimits, LIMIT_PROFILES } from "./limits.js"
import { generateLong, LONG_PROFILES } from "./long.js"
import { generatePatches, PATCH_PROFILES } from "./patches.js"
import { generateSync, SYNC_PROFILES } from "./sync.js"
import { generateValues } from "./values.js"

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

// One writer's formatted text: an array of { char, marks } and { block } items, one per position.
// It keeps edits in bounds. It ignores mark expansion, so its marks are exact only after updateSpans.
function textSpans(items) {
  const spans = []
  for (const { block, char, marks } of items) {
    const last = spans.at(-1)
    if (block) spans.push({ block })
    else if (last?.text && JSON.stringify(last.marks) === JSON.stringify(marks)) last.text += char
    else spans.push({ text: char, marks })
  }
  return spans.map(({ block, text, marks }) =>
    block ? { block } : { text, ...(Object.keys(marks).length && { marks }) },
  )
}
const plain = (text) => Array.from(text, (char) => ({ char, marks: {} }))
function setMark(items, start, end, name, value) {
  return items.map((item, i) => {
    if (item.block || i < start || i >= end) return item
    const { [name]: _, ...marks } = item.marks
    if (value) marks[name] = value
    // Sorted names let textSpans compare marks as JSON.
    return { ...item, marks: Object.fromEntries(Object.entries(marks).sort(([a], [b]) => (a < b ? -1 : 1))) }
  })
}
const EXPANDS = ["before", "after", "both", "none"]
const MARKS = ["bold", "link", "size"]

// Return a mutation and the items it should leave.
function richTextEdit(kind, items, token, pick) {
  const path = ["line"]
  const upTo = (n) => pick(Array.from({ length: n + 1 }, (_, i) => i))
  const range = () => {
    const start = upTo(items.length - 1)
    return [start, Math.min(items.length, start + pick([1, 2, 5, 20]))]
  }
  const markValue = (name) =>
    ({ bold: { bool: true }, link: { str: token }, size: { int: String(pick([1, 2, 9])) } })[name]
  const block = () => ({
    type: { str: pick(["paragraph", "heading", "item"]) },
    parents: { list: pick([[], ["list"], ["quote", "list"]]).map((str) => ({ str })) },
    attrs: { map: pick([{}, { level: { int: String(pick([1, 2, 3])) } }]) },
  })
  if (kind === "mark" || kind === "unmark") {
    const [start, end] = range()
    const name = pick(MARKS)
    const value = kind === "mark" ? markValue(name) : undefined
    return [
      [kind, path, start, end, name, ...(value ? [value] : []), pick(EXPANDS)],
      setMark(items, start, end, name, value),
    ]
  }
  if (kind === "split") {
    const index = upTo(items.length)
    const added = { block: block() }
    return [["splitBlock", path, index, added.block], items.toSpliced(index, 0, added)]
  }
  const blocks = items.flatMap((item, i) => (item.block ? [i] : []))
  if (kind === "join") {
    if (!blocks.length) return richTextEdit("split", items, token, pick)
    const index = pick(blocks)
    return [["joinBlock", path, index], items.toSpliced(index, 1)]
  }
  // updateSpans: rewrite the text as an editor or a service would, from its spans.
  let next = items
  for (let n = pick([1, 2, 3]); n > 0; n--) {
    const change = pick(["format", "clear", "retype", "paragraph", "replace", "join"])
    const at = next.flatMap((item, i) => (item.block ? [i] : []))
    const start = upTo(next.length)
    const end = Math.min(next.length, start + pick([1, 3, 8]))
    if (change === "format") {
      const name = pick(MARKS)
      next = setMark(next, start, end, name, markValue(name))
    } else if (change === "clear") next = setMark(next, start, end, pick(MARKS))
    else if (change === "retype" && at.length) next = next.with(pick(at), { block: block() })
    else if (change === "join" && at.length) next = next.toSpliced(pick(at), 1)
    else if (change === "replace") next = next.toSpliced(start, end - start, ...plain(token))
    else next = next.toSpliced(start, 0, { block: block() }, ...plain(token))
  }
  const marks = Object.fromEntries(MARKS.map((name) => [name, pick(EXPANDS)]))
  return [["updateSpans", path, textSpans(next), { default: pick(EXPANDS), marks }], next]
}

const SEQ = ["core", "list", "text", "counter"]
const RICH = [...SEQ, "history", "binary", "changes", "queue"]
// Each profile covers these capabilities, so that an implementation can add them in turn. Schedules
// that share scalar keys also need conflicts@1.
const CAPABILITIES = {
  core: ["core"],
  // Inserts, deletes, replacements and splices anywhere in a list or text.
  seq: SEQ,
  // Reads at several points in the past.
  history: [...SEQ, "history"],
  // Exchange between implementations, with changes shuffled and repeated.
  rich: RICH,
  // Formatting that overlaps typing and other formatting.
  marks: [...RICH, "marks"],
  // Block markers and whole-text updates.
  spans: [...RICH, "marks", "spans"],
  // The same, also with characters of several scalars. Rust and JavaScript fail these because of
  // automerge/automerge#1840, so run it only for implementations without that bug.
  graphemes: [...RICH, "marks", "spans"],
}
// The models in these files predict every result. They decide which keys replicas share.
const MODELS = [
  ["cursors", CURSOR_PROFILES, generateCursors],
  ["sync", SYNC_PROFILES, generateSync],
  ["conflicts", CONFLICT_PROFILES, generateConflicts],
  ["values", ["values", "pastvalues"], generateValues],
  ["patches", PATCH_PROFILES, generatePatches],
  ["incremental", INCREMENTAL_PROFILES, generateIncremental],
  ["limits", LIMIT_PROFILES, generateLimits],
  ["long", LONG_PROFILES, generateLong],
]
export const MODELLED = MODELS.flatMap(([, profiles]) => profiles)
export const PROFILES = [...Object.keys(CAPABILITIES), ...MODELLED]

// Bump each affected profile when the same seed produces different steps or predictions,
// including changes inherited from a shared model. Replay reads saved steps, not this table.
const VERSIONS = {
  core: 3, seq: 3, history: 3, rich: 3, marks: 3, spans: 3, graphemes: 3,
  cursors: 2, elements: 2, blocks: 3, transfer: 3,
  sync: 2, conflicts: 2, values: 2, pastvalues: 1,
  patches: 2, incremental: 1, limits: 2, wide: 1, long: 1,
}

export function generate(seed, { disjoint = false, profile = "rich" } = {}) {
  if (!PROFILES.includes(profile)) throw Error("unknown profile " + profile)
  const source = (file) => `generators/${file}.js v${VERSIONS[profile]} (${profile})`
  const pick = rng(seed)
  if (MODELLED.includes(profile)) {
    if (disjoint) throw Error(profile + " decides itself which keys replicas share")
    const [file, , model] = MODELS.find(([, profiles]) => profiles.includes(profile))
    return {
      format: 1,
      id: profile + "-" + seed,
      seed,
      description: "Generated " + profile + " schedule (seed " + seed + ")",
      source: source(file),
      basis: "invariant",
      ...model(pick, profile, generate),
    }
  }
  const capabilities = [...CAPABILITIES[profile], ...(disjoint ? [] : ["conflicts"])]
  const has = (capability) => capabilities.includes(capability)
  const steps = []
  const add = (op, doc, fields = {}) => steps.push({ op, doc, ...fields })

  // Formatted text starts longer, so that concurrent ranges overlap.
  const initialText = has("marks") ? "Plan 💡 the day" : "a💡b"
  let initialItems = plain(initialText)

  add("create", "a", { actor: "aa" })
  const initDo = [
    ["put", ["meta"], { map: {} }],
    ["put", ["meta", "tag"], { str: "v0" }],
    ["put", ["k0"], { int: "1" }],
  ]
  if (has("list")) {
    initDo.push(
      ["put", ["n"], { counter: "0" }],
      ["put", ["line"], { text: initialText }],
      ["put", ["items"], { list: [] }],
      ["insert", ["items", 0], { str: "init" }],
      ["insert", ["items", 1], { int: "1" }],
    )
  }
  if (has("spans")) {
    const [mutation, items] = richTextEdit("split", initialItems, "", pick)
    initDo.push(mutation)
    initialItems = items
  }
  add("edit", "a", { do: initDo })
  add("check", "a", { as: "base" })

  for (const doc of ["b", "c"]) add("fork", doc, { from: "a", actor: { b: "bb", c: "cc" }[doc] })

  let total = 0
  let totalChanges = 1
  // Core's updateSpans deletes one scalar for each grapheme it removes, which corrupts text. The
  // update-spans-graphemes scenario covers that, so the spans profile stays with single scalars.
  const glyphs = profile === "spans" ? ["🍉", "\u00e9", "x", "→"] : ["🍉", "é", "x", "👩‍💻", "e\u0301", "🇬🇧"]
  const docKeys = { a: "k0", b: "k1", c: "k2" }

  for (const doc of ["a", "b", "c"]) {
    // Track per-replica sequential lengths and exact current map values so every edit
    // is guaranteed by construction to emit a real operation and stay in bounds.
    let listLen = 2
    let items = initialItems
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
        has("marks")
          ? [
              ...["map", "list_ins", "text_ins", "text_ins", "text_del", "mark", "mark", "unmark"],
              ...(has("spans") ? ["split", "split", "join", "update", "update", "update"] : []),
            ]
          : has("list")
            ? ["map", "meta", "list_ins", ...(disjoint ? [] : ["list_put"]), "list_del", "text_ins", "text_del"]
            : ["map", "meta", "map_del"],
      )
      let written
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
        const pos = pick(Array.from({ length: items.length + 1 }, (_, k) => k))
        const ins = pick(glyphs) + doc
        ops.push(["splice", ["line"], pos, 0, ins])
        items = items.toSpliced(pos, 0, ...plain(ins))
      } else if (kind === "text_del" && items.length > 0) {
        const pos = pick(Array.from({ length: items.length }, (_, k) => k))
        const del = Math.min(pick([1, 2]), items.length - pos)
        ops.push(["splice", ["line"], pos, del, ""])
        items = items.toSpliced(pos, del)
      } else if (["mark", "unmark", "split", "join", "update"].includes(kind) && items.length > 0) {
        const [mutation, next] = richTextEdit(kind, items, token, pick)
        ops.push(mutation)
        items = next
        // An observation leaves out text without spans.
        if (kind === "update" && items.length) written = textSpans(items)
      } else {
        ops.push(putScalar())
      }
      if (has("list")) {
        const delta = pick([-3, -1, 1, 2, 7])
        total += delta
        ops.push(["inc", ["n"], String(delta)])
      }
      add("edit", doc, { do: ops })
      // The text must now match what was written, whatever it held before.
      if (written) add("check", doc, { as: "written_" + doc + i, expect: { spans: { "/line": written } } })
      if (has("history") && i === 1 && doc !== "c") add("check", doc, { as: "mid_" + doc })
    }
  }

  add("fork", "reverse", { from: "a", actor: "dd" })
  for (const from of ["b", "c"]) add("merge", "a", { from })
  add("check", "a", { as: "joined", expect: { headCount: 3 } })
  for (const from of ["c", "b"]) add("merge", "reverse", { from })
  add("check", "reverse", { as: "reversed", same: "joined" })
  add("merge", "a", { from: "b" })
  add("check", "a", { as: "again", same: "joined" })

  if (has("history")) {
    add("check", "a", { as: "past_base", at: "base", same: "base" })
    add("check", "a", { as: "past_a", at: "mid_a", same: "mid_a" })
    add("check", "a", { as: "past_b", at: "mid_b", same: "mid_b" })
  }

  if (has("binary")) {
    add("save", "a", { as: "bytes" })
    add("load", "foreign", { actor: "ee", side: "reader", data: "bytes" })
    add("check", "foreign", { as: "persisted", same: "joined" })
    add("check", "foreign", { as: "foreign_base", at: "base", same: "base" })
    if (has("marks")) add("check", "foreign", { as: "foreign_b", at: "mid_b", same: "mid_b" })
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
  } else if (has("list")) {
    add("edit", "a", {
      do: ["items", "line", "meta", "k0", "k1", "k2"].map((k) => ["del", [k]]),
    })
    add("check", "a", { as: "total", expect: { state: { n: { counter: String(total) } } } })
    if (has("history")) add("check", "a", { as: "joined_after_del", at: "joined", same: "joined" })
  } else {
    // Core-only projection check: delete all keys and verify clean empty state.
    add("edit", "a", { do: ["meta", "k0", "k1", "k2"].map((k) => ["del", [k]]) })
    add("check", "a", { as: "cleared", expect: { state: {} } })
  }

  return {
    format: 1,
    id: (disjoint ? "disjoint-" : "") + profile + "-" + seed,
    category: has("binary") ? "interop" : "core",
    seed,
    description:
      "Generated " +
      profile +
      " schedule" +
      (disjoint ? " with disjoint scalar keys" : "") +
      " (seed " +
      seed +
      ")",
    source: source("random"),
    basis: "invariant",
    requires: capabilities.map((x) => x + "@1"),
    steps,
  }
}
