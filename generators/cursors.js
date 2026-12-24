// Random edits to a text, and optionally a list, whose results this file predicts by itself.
// Every expected text, cursor position and element ID comes from the model below, not from Automerge.

// A prediction that another implementation could contradict and still converge.
export const CHOICE = { basis: "reference", source: "automerge 0.13.0" }
const NEXT = {
  basis: "specified",
  source: "MoveCursor::After, https://github.com/automerge/automerge/blob/bc2d09ef52672fc7b1453d249c2995e9345ea381/rust/automerge/src/cursor.rs#L65",
}

// The documented order of a sequence. Each element follows the one it was inserted after. Of several
// inserted after the same one, the latest comes first. Deleted elements keep their place.
export class Sequence {
  constructor(elements = new Map(), builtOnChoice = false) {
    this.elements = elements
    this.builtOnChoice = builtOnChoice
  }
  clone() {
    return new Sequence(new Map([...this.elements].map(([id, e]) => [id, { ...e }])), this.builtOnChoice)
  }
  merge(other) {
    this.builtOnChoice ||= other.builtOnChoice
    for (const [id, e] of other.elements) {
      const mine = this.elements.get(id)
      if (mine) mine.deleted ||= e.deleted
      else this.elements.set(id, { ...e })
    }
  }
  all() {
    const children = new Map()
    for (const e of this.elements.values()) {
      if (!children.has(e.after)) children.set(e.after, [])
      children.get(e.after).push(e)
    }
    for (const list of children.values())
      list.sort((x, y) => x.counter - y.counter || (x.actor < y.actor ? -1 : 1))
    const out = []
    const pending = [...(children.get(null) ?? [])]
    while (pending.length) {
      const e = pending.pop()
      out.push(e)
      pending.push(...(children.get(e.id) ?? []))
    }
    return out
  }
  visible() {
    return this.all().filter((e) => !e.deleted)
  }
  insert(index, value, counter, actor) {
    this.add(index, this.visible(), { value, counter, actor })
  }
  // The new element follows the visible one before it. It remembers what its writer had and saw.
  add(index, visible, { value, counter, actor }) {
    this.reach(visible)
    const id = counter + "@" + actor
    const after = index ? visible[index - 1].id : null
    const [had, saw] = [this.elements.keys(), visible.map((e) => e.id)].map((ids) => new Set(ids))
    this.elements.set(id, { id, counter, actor, after, value, deleted: false, had, saw })
  }
  // An edit names its place by index. If the order was a choice, so is what the edit did.
  reach(visible) {
    this.builtOnChoice ||= this.isChoice(visible)
  }
  // Whether the order of these elements is Automerge's choice. It is when two were inserted at the
  // same time, with nothing between them that both writers saw.
  isChoice(shown) {
    if (this.builtOnChoice) return true
    const all = this.all()
    const ids = new Set(shown.map((e) => e.id))
    const together = (x, y) => !x.had.has(y.id) && !y.had.has(x.id)
    return all.some((x, i) => {
      if (!ids.has(x.id)) return false
      const fixed = []
      for (const y of all.slice(i + 1)) {
        if (ids.has(y.id) && together(x, y) && !fixed.some((id) => y.saw.has(id))) return true
        if (x.saw.has(y.id)) fixed.push(y.id)
      }
      return false
    })
  }
  delete(index) {
    const visible = this.visible()
    this.reach(visible)
    this.elements.get(visible[index].id).deleted = true
  }
  // Where a cursor on this element resolves: to it, or else to the next one that is not deleted.
  position(id) {
    const all = this.all()
    return all.slice(0, all.findIndex((e) => e.id === id)).filter((e) => !e.deleted).length
  }
  text() {
    return this.visible().map((e) => e.value).join("")
  }
}

const GLYPHS = ["x", "é", "→", "🍉", "e\u0301", "🇬🇧", "👩‍💻"]
// How a block marker reads in the text.
const MARKER = "\ufffc"
const TEXT = ["line"]
const LIST = ["items"]

// Each profile edits a text and resolves cursors in it, and adds one thing to that:
// - elements: a list, and lookups by element ID
// - blocks: blocks that split and join the text
// - transfer: two implementations that exchange their changes and cursors
export const CURSOR_PROFILES = ["cursors", "elements", "blocks", "transfer"]

export function generateCursors(pick, profile) {
  const [elements, blocks, transfer] = ["elements", "blocks", "transfer"].map((p) => p === profile)
  // automerge-swift 0.7.2 runs only the first profile, which avoids two old bugs.
  const old = profile === "cursors"
  const steps = []
  const replicas = new Map()
  const cursors = []
  const lookups = []
  const checkpoints = []
  let names = 0
  const upTo = (n) => pick(Array.from({ length: n + 1 }, (_, i) => i))
  const name = (kind) => kind + ++names
  const add = (op, doc, fields) => steps.push({ op, doc, ...fields })
  const paths = elements ? [TEXT, LIST] : [TEXT]
  const sequence = (state, path) => (path === TEXT ? state.text : state.list)
  const snapshot = ({ text, list, changes }) => ({ text: text.clone(), list: list.clone(), changes: new Set(changes) })

  function insert(r, path, index, value) {
    if (path === LIST) {
      r.list.insert(index, value, ++r.max, r.actor)
      return ["insert", [...LIST, index], { str: value }]
    }
    Array.from(value).forEach((c, i) => r.text.insert(index + i, c, ++r.max, r.actor))
    return ["splice", TEXT, index, 0, value]
  }
  function remove(r, path, index, count) {
    // Each deleted element is one operation.
    for (let i = 0; i < count; i++) sequence(r, path).delete(index)
    r.max += count
    return path === LIST ? ["del", [...LIST, index]] : ["splice", TEXT, index, count, ""]
  }
  function split(r, index) {
    r.text.insert(index, MARKER, ++r.max, r.actor)
    r.max++ // the type of the block
    const type = pick(["paragraph", "heading"])
    r.text.visible()[index].block = { type: { str: type } }
    return ["splitBlock", TEXT, index, { type: { str: type } }]
  }
  function join(r) {
    const index = pick([...r.text.visible().entries()].filter(([, e]) => e.block))[0]
    remove(r, TEXT, index, 1)
    return ["joinBlock", TEXT, index]
  }
  function randomEdit(r) {
    if (blocks && pick([true, false, false])) {
      const visible = r.text.visible()
      return visible.some((e) => e.block) && pick([true, false]) ? join(r) : split(r, upTo(visible.length))
    }
    const path = pick(elements ? [TEXT, TEXT, LIST] : [TEXT])
    const length = sequence(r, path).visible().length
    if (length && pick([true, true, false])) {
      const index = upTo(length - 1)
      return remove(r, path, index, path === LIST ? 1 : Math.min(pick([1, 2, 5]), length - index))
    }
    return insert(r, path, upTo(length), path === LIST ? "item" + ++names : pick(GLYPHS) + pick(["", r.actor[0]]))
  }
  // The text between block markers, and the markers themselves.
  function spans(text) {
    const out = []
    for (const { value, block } of text.visible()) {
      if (block) out.push({ block })
      else if (out.at(-1)?.text) out.at(-1).text += value
      else out.push({ text: value })
    }
    return out
  }
  function check(doc) {
    const r = replicas.get(doc)
    const as = name("check")
    const state = { line: { text: r.text.text() } }
    if (elements) state.items = { list: r.list.visible().map((e) => ({ str: e.value })) }
    const expect = { state }
    if (blocks) expect.spans = r.text.visible().length ? { "/line": spans(r.text) } : {}
    const choice = [r.text, r.list].some((seq) => seq.isChoice(seq.visible()))
    add("check", doc, { as, expect, ...(choice && CHOICE) })
    checkpoints.push({ as, state: snapshot(r), docs: new Set([doc]) })
  }
  const known = (doc) => checkpoints.filter((c) => c.docs.has(doc))
  // The current state, or that at an earlier checkpoint.
  function view(doc) {
    const past = pick([false, false, true]) && known(doc).length ? pick(known(doc)) : null
    return past ? { state: past.state, at: { at: past.as } } : { state: replicas.get(doc), at: {} }
  }
  function makeCursor(doc) {
    const { state, at } = view(doc)
    const path = pick(paths)
    const seq = sequence(state, path)
    const visible = seq.visible()
    // automerge-swift 0.7.2 compares a past index with the current length. The
    // cursor-history-shortened scenario covers that.
    const limit = !old || !at.at ? visible.length : Math.min(visible.length, replicas.get(doc).text.visible().length)
    const index = limit && pick([true, true, true, true, false]) ? upTo(limit - 1) : "end"
    const as = name("cursor")
    add("cursor", doc, { path, index, ...at, as })
    const seen = new Set(visible.map((e) => e.id))
    cursors.push({ as, path, id: index === "end" ? null : visible[index].id, seen })
  }
  function resolve(doc, cursor, { state, at }) {
    const { path, id, seen } = cursor
    const seq = sequence(state, path)
    const length = seq.visible().length
    if (id && !seq.elements.has(id)) return
    const expect = id ? seq.position(id) : length
    const fields = { path, cursor: cursor.as, ...at, as: name("position"), expect }
    if (id && seq.elements.get(id).deleted) {
      // Releases before 0.13.0 reject this. The cursor-trailing-deleted scenario covers it.
      if (old && at.at && expect === length) return
      // Core stops at the next element, but documents that it must be one the cursor was made with.
      const all = seq.all()
      const next = all.slice(all.findIndex((e) => e.id === id)).find((e) => !e.deleted)
      Object.assign(fields, next && !seen.has(next.id) ? CHOICE : NEXT)
    }
    if (id && seq.isChoice([...seq.visible(), seq.elements.get(id)])) Object.assign(fields, CHOICE)
    add("position", doc, fields)
  }
  function listElements(doc) {
    const { state, at } = view(doc)
    const path = pick(paths)
    const seq = sequence(state, path)
    const ids = seq.visible().map((e) => e.id)
    const as = name("elements")
    add("elements", doc, { path, ...at, as, expect: ids, ...(seq.isChoice(seq.visible()) && CHOICE) })
    if (ids.length) {
      const index = upTo(ids.length - 1)
      lookups.push({ element: [as, index], id: ids[index], path })
    }
  }
  function lookUp(doc, { element, id, path }, { state, at }) {
    const visible = sequence(state, path).visible()
    const index = visible.findIndex((e) => e.id === id)
    const choice = index >= 0 && sequence(state, path).isChoice(visible)
    add("position", doc, {
      path, element, ...at, as: name("position"), expect: index < 0 ? null : index, ...(choice && CHOICE),
    })
  }
  function merge(doc, from) {
    const [into, other] = [replicas.get(doc), replicas.get(from)]
    into.text.merge(other.text)
    into.list.merge(other.list)
    into.max = Math.max(into.max, other.max)
    for (const c of other.changes) into.changes.add(c)
    if (into.side === other.side) add("merge", doc, { from })
    else {
      // Send everything, or only what is new since a state that both have.
      const shared = checkpoints.filter((c) => c.docs.has(doc) && c.docs.has(from))
      const as = name("changes")
      const since = pick([true, false]) && pick(shared)
      const had = since ? since.state.changes : new Set()
      const count = [...other.changes].filter((c) => !had.has(c)).length
      add("changes", from, { as, ...(since && { since: since.as }), count })
      add("apply", doc, { data: as })
    }
    for (const c of checkpoints) if (c.docs.has(from)) c.docs.add(doc)
  }
  function copy(op, doc, actor, from, fields) {
    add(op, doc, { actor, ...fields })
    replicas.set(doc, { ...snapshot(replicas.get(from)), actor, max: replicas.get(from).max, side: fields.side })
    for (const c of checkpoints) if (c.docs.has(from)) c.docs.add(doc)
  }

  add("create", "a", { actor: "aa" })
  const first = { text: new Sequence(), list: new Sequence(), actor: "aa", max: 0, changes: new Set([0]) }
  replicas.set("a", first)
  first.max++ // the text object itself
  const initial = pick(["", "ab", "Plan 💡 it"])
  Array.from(initial).forEach((c, i) => first.text.insert(i, c, ++first.max, "aa"))
  const start = [["put", TEXT, { text: initial }]]
  if (elements) {
    first.max++
    start.push(["put", LIST, { list: [] }])
    for (const [i, value] of ["one", "two"].entries()) start.push(insert(first, LIST, i, value))
  }
  add("edit", "a", { do: start })
  check("a")
  if (transfer) {
    add("save", "a", { as: "shared" })
    copy("load", "b", "bb", "a", { side: "reader", data: "shared" })
  } else copy("fork", "b", "bb", "a", { from: "a" })
  copy("fork", "c", "cc", "a", { from: "a" })

  for (let i = pick([8, 12, 16]); i > 0; i--) {
    const doc = pick(["a", "b", "c"])
    if (pick([true, false, false, false])) merge(doc, pick(["a", "b", "c"].filter((d) => d !== doc)))
    else {
      const count = pick([1, 1, 2, 3])
      replicas.get(doc).changes.add(steps.length)
      add("edit", doc, { do: Array.from({ length: count }, () => randomEdit(replicas.get(doc))) })
    }
    if (pick([true, false, false])) check(doc)
    makeCursor(doc)
    resolve(doc, pick(cursors), view(doc))
    if (elements) {
      listElements(doc)
      if (lookups.length) lookUp(doc, pick(lookups), view(doc))
    }
  }

  // Bring everyone's edits together in two orders, then reopen the result.
  for (const [doc, from] of [["a", "b"], ["a", "c"], ["c", "b"], ["c", "a"]]) merge(doc, from)
  add("save", "a", { as: "bytes" })
  copy("load", "opened", "ee", "a", { ...(transfer && { side: "reader" }), data: "bytes" })
  for (const doc of ["a", "c", "opened"]) {
    check(doc)
    const now = { state: replicas.get(doc), at: {} }
    for (const cursor of cursors) {
      resolve(doc, cursor, now)
      resolve(doc, cursor, view(doc))
    }
    for (const lookup of lookups) lookUp(doc, lookup, now)
    if (elements) listElements(doc)
  }

  const capabilities = ["core", "text", "history", "binary", "cursors"]
  if (elements) capabilities.push("list", "list-cursors", "elements")
  if (blocks) capabilities.push("spans")
  if (transfer) capabilities.push("changes", "cursor-exchange")
  return {
    category: transfer ? "interop" : "cursors",
    requires: capabilities.map((c) => c + "@1"),
    steps,
  }
}
