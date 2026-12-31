// Synthetic development histories for docs/read-checkpoint.md. Encode both routes from
// the transactions, never by reading back a document or asking an adapter for history.
import { changeBody, changeHash, chunk, documentBody, sleb } from "./format.js"

const hex = (bytes) => bytes.toString("hex")
const assignment = ([key, value]) => ({ key, meta: value === null ? 0 : value ? 2 : 1 })

// Parents are indices in the input schedule. Within each change, sets stay in op order.
export function history(transactions) {
  const hashes = [], batch = [], changes = [], rows = []
  const table = [...new Set(transactions.map((t) => t.actor))].sort()
  const actors = {}, graph = {}, trace = {}, tips = new Set(), entries = []
  for (const { actor, seq = 1, start = 1, parents = [], sets } of transactions) {
    const deps = parents.map((i) => hashes[i]).sort()
    const ops = sets.map(assignment)
    const body = changeBody(ops, { actor, seq, start, deps })
    const hash = changeHash(body)
    hashes.push(hash)
    batch.push(hex(chunk(1, body)))
    graph[hash] = deps
    actors[hash] = actor
    tips.add(hash)
    for (const parent of deps) tips.delete(parent)

    const index = table.indexOf(actor)
    const maxOp = start + sets.length - 1
    changes.push({ actor: index, seq, maxOp, deps: deps.map((h) => hashes.indexOf(h)) })
    const assignments = sets.map(([key, scalar], i) => {
      const value = scalar === null ? { null: null } : { bool: scalar }
      entries.push([key, value])
      rows.push({ ...ops[i], id: [index, start + i] })
      return { id: `${start + i}@${actor}`, object: "_root", key, value, pred: [] }
    })
    trace[hash] = {
      actor, seq: String(seq), deps, start: String(start), maxOp: String(maxOp),
      time: "0", message: "", suffix: "", ops: assignments, bytes: batch.at(-1),
    }
  }
  const heads = [...tips].sort()
  const observation = { state: Object.fromEntries(entries), objects: {}, conflicts: {}, graph, actors, heads }
  function document({ omitIndex, staleHead, extraRow } = {}) {
    const sorted = extraRow ? [...rows, extraRow] : [...rows]
    sorted.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
    const body = documentBody(changes, sorted, {
      actors: table,
      heads: staleHead ? [staleHead] : heads,
      index: omitIndex ? [] : heads.map((h) => hashes.indexOf(h)),
      // With no rows even the default zero-length columns must be absent.
      ...(changes.length ? {} : { editChanges: () => [], edit: () => [] }),
    })
    return hex(chunk(0, body))
  }
  return { batch, document, observation, trace }
}

function badChecksum(data) {
  const bytes = Buffer.from(data, "hex")
  bytes[4] ^= 1
  return hex(bytes)
}

export function readVectors() {
  const vectors = []
  function pair(id, transactions, expected = "valid") {
    const h = history(transactions)
    const common = { id, expected }
    if (expected === "valid") {
      common.observation = h.observation
      common.trace = h.trace
    }
    vectors.push({ ...common, route: "document", data: h.document() }, { ...common, route: "batch", data: h.batch })
    return h
  }
  pair("empty", [])
  const base = { actor: "bb", sets: [["n", null], ["f", false], ["t", true]] }
  const next = { actor: "00", start: 4, parents: [0], sets: [["c", true], ["b", false]] }
  const resume = { actor: "bb", seq: 2, start: 6, parents: [1], sets: [["a", null]] }
  pair("chain", [base, next, resume]) // previous bb reachable only through 00
  const adjacent = pair("adjacent", [base, next])
  pair("gap", [base, { ...next, start: 8 }])
  pair("wrong-start", [base, { ...next, start: 3 }], "invalid")
  vectors.push({ id: "missing-dependency", route: "batch", data: adjacent.batch.slice(1), expected: "invalid" })

  const left = { actor: "aa", start: 4, parents: [0], sets: [["left", true]] }
  const fork = pair("fork-left", [base, left, next])
  pair("fork-right", [base, next, left])
  vectors.push({ id: "omitted-index", route: "document", data: fork.document({ omitIndex: true }),
    expected: "valid", observation: fork.observation, trace: fork.trace })

  // Keep sequence, counters and the dependency on 00. Only the edge back to bb is lost.
  const unrelated = { ...next, parents: [] }
  pair("connected", [base, unrelated, { ...resume, parents: [0, 1] }])
  pair("disconnected", [base, unrelated, resume], "invalid")

  const single = { actor: "aa", sets: [["flag", false]] }
  const original = pair("original", [single])
  const repaired = pair("retag", [{ ...single, sets: [["flag", true]] }])
  vectors.push(
    { id: "stale-head", route: "document", expected: "invalid",
      data: repaired.document({ staleHead: original.observation.heads[0] }) },
    { id: "bad-checksum", route: "document", expected: "invalid", data: badChecksum(original.document()) },
    { id: "bad-checksum", route: "batch", expected: "invalid", data: original.batch.map(badChecksum) },
    { id: "unowned", route: "document", expected: "invalid",
      data: original.document({ extraRow: { key: "ghost", id: [0, 2], meta: 0 } }) },
  )

  function unsupported(id, tx, options) {
    const body = changeBody(tx.sets.map(assignment), { actor: tx.actor, ...options })
    vectors.push({ id, route: "batch", data: [hex(chunk(1, body))], expected: "unsupported" })
  }
  unsupported("time", single, { time: 1 })
  unsupported("suffix", single, { trailing: Buffer.from([1]) })
  const repeat = { actor: "aa", sets: [["x", true], ["y", true]] }
  pair("repeat", [repeat])
  unsupported("noncanonical", repeat, {
    // Encode the two true tags literally instead of one maximal repeat.
    edit: (columns) => columns.map(([spec, data]) => [spec, spec === 0x56 ? Buffer.from([...sleb(-2), 2, 2]) : data]),
  })
  return vectors
}
