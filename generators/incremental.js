// Random sessions of replicas that save incrementally, whose files this file predicts by itself.
// They compact their files, lose the end of a write in a crash, reopen, and exchange pieces.

export const INCREMENTAL_PROFILES = ["incremental"]

// Every actor writes only its own keys, so the changes that a document holds determine its state.
function stateOf(changes) {
  const latest = new Map()
  for (const c of changes) if (!(latest.get(c.key)?.n > c.n)) latest.set(c.key, c)
  return Object.fromEntries([...latest].filter(([, c]) => c.value).map(([key, c]) => [key, c.value]))
}

export function generateIncremental(pick) {
  const steps = []
  const replicas = []
  let names = 0
  const name = (kind) => kind + ++names
  const add = (op, doc, fields) => steps.push({ op, doc, ...fields })

  function edit(r) {
    const n = ++names
    const key = r.actor + pick([0, 1, 2])
    const value = stateOf(r.changes)[key] && pick([true, false, false]) ? null : { str: "v" + n }
    r.changes = new Set(r.changes).add({ n, key, value })
    add("edit", r.doc, { do: [value ? ["put", [key], value] : ["del", [key]]] })
  }
  function check(r) {
    const as = name("check")
    add("check", r.doc, { as, expect: { state: stateOf(r.changes), changeCount: r.changes.size } })
    r.checks.push({ as, changes: r.changes })
    return as
  }
  // Append what is new to the replica's file, as a piece that holds exactly those changes.
  function append(r) {
    const as = name("piece")
    const changes = r.changes.difference(r.saved)
    add("saveIncremental", r.doc, { as, quiet: !changes.size })
    if (changes.size) r.file.push({ as, changes })
    r.saved = r.changes
  }
  function compact(r) {
    const as = name("full")
    add("save", r.doc, { as })
    r.file = [{ as, changes: r.changes }]
    r.saved = r.changes
  }
  // A piece since an earlier check, whether or not other pieces hold those changes too.
  function since(r) {
    const { as: from, changes } = pick(r.checks)
    const as = name("since")
    const added = r.changes.difference(changes)
    add("saveIncremental", r.doc, { as, since: from, quiet: !added.size })
    return { as, changes: added, needs: changes }
  }
  function open(r, changes, load) {
    r.doc = r.id + ++names
    r.actor = (0xd000 + names).toString(16)
    load({ actor: r.actor, ...(r.side && { side: r.side }) })
    r.changes = changes
    r.checks = []
    check(r)
    // Opening a file does not count as saving it, so begin a new one.
    compact(r)
  }
  function reopen(r) {
    if (pick([true, false])) append(r)
    const all = r.file.reduce((held, { changes }) => held.union(changes), new Set())
    const data = r.file.map(({ as }) => as)
    if (pick([true, false])) return open(r, all, (fields) => add("load", r.doc, { ...fields, data }))
    // Lose the end of the last write. A piece with one change disappears with it.
    const last = r.file.at(-1)
    const cut = r.file.length > 1 && last.changes.size === 1
    const kept = cut ? r.file.slice(0, -1).reduce((held, { changes }) => held.union(changes), new Set()) : all
    if (cut) add("rejectLoad", name("strict"), { actor: (0xe000 + names).toString(16), data, drop: 1 })
    open(r, kept, (fields) => {
      add("load", r.doc, { ...fields, data: data[0] })
      if (data.length > 1) add("loadIncremental", r.doc, { data: data.slice(1), ...(cut && { drop: pick([1, 5]) }) })
    })
  }
  function exchange(r, from) {
    // The receiver needs what the piece depends on. A whole file depends on nothing.
    const piece = from.checks.length && pick([true, true, false]) ? since(from) : null
    if (piece?.changes.size && piece.needs.isSubsetOf(r.changes)) add("loadIncremental", r.doc, { data: piece.as })
    else {
      append(from)
      const order = from.file.map(({ as }) => as)
      for (const data of pick([true, false]) ? [order] : order) add("loadIncremental", r.doc, { data })
    }
    r.changes = r.changes.union(from.changes)
    check(r)
  }

  for (const [id, actor, side] of [["a", "aa"], ["b", "bb", "reader"]]) {
    const r = { id, doc: id, actor, side, changes: new Set(), saved: new Set(), file: [], checks: [] }
    add("create", id, { actor, ...(side && { side }) })
    edit(r)
    compact(r)
    replicas.push(r)
  }
  for (let i = pick([10, 20, 30]); i > 0; i--) {
    const r = pick(replicas)
    const action = pick(["edit", "edit", "edit", "append", "append", "compact", "check", "exchange", "exchange", "reopen"])
    if (action === "edit") for (let n = pick([1, 1, 3]); n > 0; n--) edit(r)
    if (action === "append") append(r)
    if (action === "compact") compact(r)
    if (action === "check") check(r)
    if (action === "exchange") exchange(r, replicas.find((x) => x !== r))
    if (action === "reopen") reopen(r)
  }
  const [a, b] = replicas
  exchange(a, b)
  exchange(b, a)
  add("check", b.doc, { as: "end", same: a.checks.at(-1).as })
  return { category: "interop", steps }
}
