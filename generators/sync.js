// Random sync sessions between three replicas, whose outcome this file predicts by itself.
// Messages cross, connections drop with messages on the way, and replicas reopen older copies.

export const SYNC_PROFILES = ["sync"]

// Every actor writes only its own keys, so the changes that a document holds determine its state.
function stateOf(changes) {
  const latest = new Map()
  for (const c of changes) if (!(latest.get(c.key)?.n > c.n)) latest.set(c.key, c)
  return Object.fromEntries([...latest].filter(([, c]) => c.value).map(([key, c]) => [key, c.value]))
}

export function generateSync(pick) {
  const steps = []
  const replicas = new Map()
  const links = []
  const backups = []
  let names = 0
  let written = 0
  const name = (kind) => kind + ++names
  const add = (op, doc, fields) => steps.push({ op, doc, ...fields })

  // A message can carry any part of what its sender had. So a replica surely has some changes, and
  // may have others. The two sets are equal once it has synced with everyone.
  const both = (x, y) => ({ sure: x.sure.union(y.sure), maybe: x.maybe.union(y.maybe) })
  function edit(r) {
    const own = Object.keys(stateOf(r.sure)).filter((key) => key.startsWith(r.actor))
    const n = ++written
    const remove = own.length && pick([true, false, false, false])
    const key = remove ? pick(own) : r.actor + pick([0, 1, 2, 3])
    const value = remove ? null : { str: "v" + n }
    const change = { n, key, value }
    r.sure = new Set(r.sure).add(change)
    r.maybe = new Set(r.maybe).add(change)
    add("edit", r.doc, { do: [remove ? ["del", [key]] : ["put", [key], value]] })
  }
  function check(r, same) {
    const as = name("check")
    // Without knowing what arrived, only compare with the other side.
    const expect = r.maybe.size === r.sure.size && { state: stateOf(r.sure), changeCount: r.sure.size }
    add("check", r.doc, { as, ...(same && { same }), ...(expect && { expect }) })
    return as
  }

  const other = (link, r) => link.ends.find((x) => x !== r)
  const stateKey = (r, peer) => r.id + " " + peer.id
  function connect(link, given = () => pick(["saved", "saved", "earlier", "fresh"])) {
    const states = link.ends.map((r) => {
      const peer = other(link, r)
      const kind = given(r)
      if (kind === "saved" && link.open) {
        const as = name("state")
        add("saveSync", r.doc, { peer: link.docs.get(peer), as })
        r.states.set(peer.id, as)
      }
      return kind === "fresh" ? undefined : r.states.get(peer.id)
    })
    link.ends.forEach((r, i) => {
      add("connect", r.doc, { peer: other(link, r).doc, ...(states[i] && { state: states[i] }) })
    })
    link.open = true
    link.docs = new Map(link.ends.map((r) => [r, r.doc]))
    link.queues = new Map(link.ends.map((r) => [r, []]))
  }
  function send(link, r) {
    const as = name("message")
    add("send", r.doc, { peer: other(link, r).doc, as })
    link.queues.get(r).push({ as, maybe: r.maybe })
  }
  function receive(link, r) {
    const { as, maybe } = link.queues.get(other(link, r)).shift()
    add("receive", r.doc, { peer: other(link, r).doc, data: as })
    r.maybe = r.maybe.union(maybe)
  }
  function sync(link) {
    const [x, y] = link.ends
    for (const r of link.ends) while (link.queues.get(other(link, r)).length) receive(link, r)
    add("sync", x.doc, { peer: y.doc })
    const all = both(x, y)
    for (const r of link.ends) Object.assign(r, all)
    check(y, check(x))
  }
  function backUp(r) {
    const data = name("copy")
    add("save", r.doc, { as: data })
    // A sync state belongs with the document as it was then.
    const states = new Map()
    for (const link of links.filter((l) => l.ends.includes(r))) {
      const as = name("state")
      add("saveSync", r.doc, { peer: other(link, r).doc, as })
      states.set(other(link, r).id, as)
    }
    backups.push({ r, data, states, sure: r.sure, maybe: r.maybe })
  }
  // Lose everything since a backup. Another replica has just received it all, so none is lost for good.
  function reopen(link, { r, data, states, sure, maybe }) {
    sync(link)
    const mine = links.filter((l) => l.ends.includes(r))
    // The peers keep their own states, which may name changes that this replica no longer has.
    const saved = mine.map((l) => {
      const peer = other(l, r)
      const as = name("state")
      add("saveSync", peer.doc, { peer: r.doc, as })
      return as
    })
    r.doc = r.id + ++names
    r.actor = (0xd0 + names).toString(16).padStart(4, "0")
    Object.assign(r, { sure, maybe, states: new Map(states) })
    add("load", r.doc, { actor: r.actor, data, ...(r.side && { side: r.side }) })
    mine.forEach((l, i) => {
      other(l, r).states.set(r.id, saved[i])
      l.open = false
      connect(l, (x) => pick(x === r ? ["earlier", "fresh"] : ["earlier", "earlier", "fresh"]))
    })
  }

  for (const [id, actor, side] of [["a", "aa"], ["b", "bb", "reader"], ["c", "cc"]]) {
    add("create", id, { actor, ...(side && { side }) })
    replicas.set(id, { id, doc: id, actor, side, sure: new Set(), maybe: new Set(), states: new Map() })
  }
  const [a, b, c] = replicas.values()
  for (const ends of [[a, b], [b, c], [a, c]]) links.push({ ends })
  for (const r of replicas.values()) for (let n = pick([0, 1, 3]); n > 0; n--) edit(r)
  for (const link of links) connect(link, () => "fresh")

  for (let i = pick([15, 25, 40]); i > 0; i--) {
    const link = pick([links[0], links[0], links[1], links[2]])
    const r = pick(link.ends)
    const action = pick(["edit", "edit", "send", "send", "send", "receive", "receive", "drop", "sync", "back up", "reopen"])
    // Long runs of changes make mistaken Bloom filter matches likely, which cost another round.
    if (action === "edit") for (let n = pick([1, 1, 2, 12]); n > 0; n--) edit(r)
    if (action === "send") send(link, r)
    if (action === "receive" && link.queues.get(other(link, r)).length) receive(link, r)
    if (action === "drop") {
      // Often lose new changes with the connection.
      if (pick([true, false])) {
        edit(r)
        send(link, r)
      }
      connect(link)
    }
    if (action === "sync") sync(link)
    if (action === "back up") backUp(r)
    if (action === "reopen") {
      const old = backups.filter((x) => link.ends.includes(x.r))
      if (old.length) reopen(link, pick(old))
    }
  }
  // Two passes bring every change to everyone, through any replica.
  for (const link of [...links, ...links]) sync(link)
  return { category: "interop", steps }
}
