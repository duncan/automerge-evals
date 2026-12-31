import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { changeWitness, inspectFile } from "../runner/format.js"
import { readVectors } from "../runner/read-vectors.js"

const vectors = readVectors()
const get = (id, route) => vectors.find((v) => v.id === id && v.route === route)
const batch = (id) => get(id, "batch").data
const document = (id) => get(id, "document").data
const bytes = (hex) => Buffer.from(hex, "hex")
const identity = (hex) => createHash("sha256").update(bytes(hex).subarray(8)).digest("hex")
const parse = (hex) => inspectFile(bytes(hex)).chunks[0]

test("development vectors are deterministic with exact observations on both routes", () => {
  assert.deepEqual(readVectors(), vectors)
  assert.equal(new Set(vectors.map((v) => v.id + ":" + v.route)).size, vectors.length)
  const empty = JSON.parse(readFileSync(new URL("../fixtures/atomic-01-empty.json", import.meta.url)))
  assert.equal(document("empty"), empty.payload.document)
  assert.deepEqual(batch("empty"), empty.payload.changes)
  assert.deepEqual(get("empty", "batch").observation, empty.observation)
  for (const { id, route, expected, observation, trace } of vectors) {
    if (expected !== "valid") {
      assert.equal(observation, undefined)
      assert.equal(trace, undefined)
      continue
    }
    const other = get(id === "omitted-index" ? "fork-left" : id, route === "batch" ? "document" : "batch")
    assert.deepEqual(observation, other.observation, id)
    assert.deepEqual(trace, other.trace, id)
    assert.deepEqual(Object.keys(trace).sort(), Object.keys(observation.graph).sort())
    if (route === "document") {
      assert.deepEqual(parse(document(id)).heads, observation.heads)
      continue
    }
    const graph = {}, actors = {}, tips = new Set()
    for (const change of batch(id)) {
      const { actor, deps } = parse(change)
      const hash = identity(change)
      const row = trace[hash]
      assert.equal(row.bytes, change)
      assert.equal(row.actor, actor)
      assert.deepEqual(row.deps, deps)
      assert.deepEqual([row.time, row.message, row.suffix], ["0", "", ""])
      assert.equal(row.maxOp, String(Number(row.start) + row.ops.length - 1))
      row.ops.forEach(({ key, ...op }, i) => {
        assert.deepEqual(op, {
          id: `${Number(row.start) + i}@${actor}`, object: "_root", value: observation.state[key], pred: [],
        })
      })
      for (const dep of deps) {
        assert(Object.hasOwn(graph, dep))
        tips.delete(dep)
      }
      tips.add(hash)
      graph[hash] = deps
      actors[hash] = actor
    }
    assert.deepEqual(observation.graph, graph)
    assert.deepEqual(observation.actors, actors)
    assert.deepEqual(observation.heads, [...tips].sort())
  }
})

test("chain remaps actors and sorts keys without changing operation or dependency order", () => {
  const { actors, changes, columns } = parse(document("chain"))
  assert.deepEqual(actors, ["00", "bb"])
  assert.deepEqual(changes.get(1), [1, 0, 1])
  assert.deepEqual(changes.get(3), [1, 1, 2])
  assert.deepEqual(columns.get(21).map((s) => bytes(s).toString()), ["a", "b", "c", "f", "n", "t"])
  assert.deepEqual(columns.get(35), [6, 5, 4, 2, 1, 3])
  const [a, b, c] = batch("chain").map(identity)
  const { trace, observation: { state, graph } } = get("chain", "batch")
  assert.deepEqual([a, b, c].map((h) => trace[h].seq), ["1", "1", "2"])
  assert.deepEqual([a, b, c].flatMap((h) => trace[h].ops.map((op) => op.key)), ["n", "f", "t", "c", "b", "a"])
  assert.deepEqual(graph, { [a]: [], [b]: [a], [c]: [b] })
  assert.deepEqual(state, {
    n: { null: null }, f: { bool: false }, t: { bool: true },
    c: { bool: true }, b: { bool: false }, a: { null: null },
  })
})

test("fork order changes head indices, not the tips or their order", () => {
  const [base, left, right] = batch("fork-left")
  assert.deepEqual(batch("fork-right"), [base, right, left])
  const tips = [identity(left), identity(right)].sort()
  for (const id of ["fork-left", "fork-right"]) {
    const indices = [...bytes(document(id)).subarray(-2)]
    assert.deepEqual(indices.map((i) => identity(batch(id)[i])), tips)
  }
  // Excluding the checksum and body length, omission changes only the final two bytes.
  assert.equal(document("omitted-index").slice(20), document("fork-left").slice(20, -4))
})

test("each refusal has a positive neighbor; no incidental draft violations", () => {
  const neighbors = {
    "bad-checksum": "original", unowned: "original", "stale-head": "retag",
    "missing-dependency": "adjacent", "wrong-start": "adjacent", disconnected: "connected",
    "overlong-count": "original", "overlong-seq": "original", "overlong-time": "original",
    "actor-order": "adjacent", "wrong-head-index": "adjacent",
    time: "original", suffix: "original", noncanonical: "repeat",
  }
  const faults = {
    unowned: "operation-has-change", "bad-checksum": "chunk-checksum", "actor-order": "actor-order",
    "overlong-count": "leb-shortest", "overlong-seq": "leb-shortest", "overlong-time": "leb-shortest",
  }
  for (const { id, route, expected, data } of vectors) {
    if (expected !== "valid") {
      const neighbor = get(neighbors[id], route)
      assert.equal(neighbor.expected, "valid")
      assert.notDeepEqual(data, neighbor.data)
      assert.equal(expected, ["time", "suffix", "noncanonical"].includes(id) ? "unsupported" : "invalid")
    }
    const rules = faults[id] ? [faults[id]] : []
    for (const hex of [data].flat()) assert.deepEqual([...inspectFile(bytes(hex)).broken], rules, id)
  }
})

test("each overlong integer adds only a redundant zero group to the original body", () => {
  // These chunks have a one-byte body length. In the change, seq follows
  // the empty dependency list and sized actor; time follows seq and start.
  for (const [id, offset, value] of [["overlong-count", 10, 1], ["overlong-seq", 13, 1], ["overlong-time", 15, 0]]) {
    const payload = id === "overlong-count" ? document : name => batch(name)[0]
    const good = bytes(payload("original")), bad = bytes(payload(id))
    assert.equal(good[offset], value)
    assert.equal(bad[8], good[8])
    assert.equal(bad[9], good[9] + 1)
    assert.deepEqual(bad.subarray(10), Buffer.concat([
      good.subarray(10, offset), Buffer.from([value | 0x80, 0]), good.subarray(offset + 1),
    ]))
    assert.equal(bad.subarray(4, 8).toString("hex"), identity(payload(id)).slice(0, 8))
  }
})

test("wrong head index points to the parent, with the child's full hash unchanged", () => {
  const good = bytes(document("adjacent")), bad = bytes(document("wrong-head-index"))
  const hashes = batch("adjacent").map(identity)
  assert.deepEqual(parse(document("wrong-head-index")).heads, [hashes[1]])
  assert.deepEqual([good.at(-1), bad.at(-1)], [1, 0])
  assert.deepEqual(bad.subarray(8, -1), good.subarray(8, -1))
})

test("the legal gap reaches the inclusive counter limit in reverse key order", () => {
  const [base, child] = batch("high-counter")
  assert.equal(base, batch("adjacent")[0])
  const witness = changeWitness(child)
  assert.deepEqual(witness.deps, [identity(base)])
  assert.deepEqual(witness.ops.map(op => [op.key, op.id]), [["c", "65534@00"], ["b", "65535@00"]])
})

test("control pairs isolate causality, counters, retagging and encoding", () => {
  assert.deepEqual(batch("missing-dependency"), batch("adjacent").slice(1))
  const [a, b] = batch("connected").map(identity)
  assert.deepEqual(parse(batch("connected")[2]).deps, [a, b].sort())
  assert.deepEqual(parse(batch("disconnected")[2]).deps, [b])
  // All these changes have one dependency, a one-byte actor and single-byte LEBs.
  const startOffset = 10 + 1 + 32 + 2 + 1
  const seconds = ["wrong-start", "adjacent", "gap"].map((id) => bytes(batch(id)[1]))
  assert.deepEqual(seconds.map((buf) => buf[startOffset]), [3, 4, 8])
  for (const buf of seconds) {
    buf[startOffset] = 4
    assert.deepEqual(buf.subarray(8), seconds[1].subarray(8))
  }
  const oldHash = identity(batch("original")[0]), newHash = identity(batch("retag")[0])
  assert.notEqual(oldHash, newHash)
  assert.equal(document("stale-head").slice(16), document("retag").slice(16).replace(newHash, oldHash))
  assert.deepEqual(get("retag", "batch").observation.state, { flag: { bool: true } })
  assert.deepEqual(get("original", "batch").observation.state, { flag: { bool: false } })
  // Single-change neighbors have no dependencies, so time follows start at offset 15.
  const timed = bytes(batch("time")[0])
  assert.equal(timed[15], 1)
  timed[15] = 0
  assert.deepEqual(timed.subarray(8), bytes(batch("original")[0]).subarray(8))
  assert.equal(parse(batch("suffix")[0]).trailing, 1)
  assert.notEqual(identity(batch("noncanonical")[0]), identity(batch("repeat")[0]))
  assert.deepEqual(parse(batch("noncanonical")[0]).columns.get(0x56), [2, 2])
})

// Admission can fail before the decoder checks the supplied heads. Match the document
// columns to individual batch witnesses even for histories that cannot be admitted.
test("document rows and head indices match batch witnesses even after actor remapping", () => {
  const companion = { unowned: "original", "actor-order": "adjacent" }
  for (const id of ["wrong-start", "disconnected", "unowned", "actor-order", "high-counter"]) {
    const { actors, changes, columns, heads } = parse(document(id))
    if (id === "actor-order") assert.deepEqual(actors, ["bb", "00"])
    const expected = batch(companion[id] ?? id).map(changeWitness)
    const hashes = expected.map(c => c.hash)
    const parents = expected.flatMap(c => c.deps)
    assert.deepEqual(heads, hashes.filter(h => !parents.includes(h)).sort())
    // These small examples use a one-byte index per head.
    assert.deepEqual([...bytes(document(id)).subarray(-heads.length)], heads.map(h => hashes.indexOf(h)))
    assert.deepEqual(changes.get(1).map(index => actors[index]), expected.map(c => c.actor))
    assert.deepEqual(changes.get(3), expected.map(c => Number(c.seq)))
    assert.deepEqual(changes.get(19), expected.map(c => Number(c.start) + c.ops.length - 1))
    assert.deepEqual(changes.get(64), expected.map(c => c.deps.length))
    assert.deepEqual(changes.get(67).map(index => hashes[index]), parents)
    const rows = expected.flatMap(c => c.ops.map(({ id, key, value }) => ({ id, key, value })))
    if (id === "unowned") rows.push({ id: "2@aa", key: "ghost", value: { null: null } })
    rows.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
    assert.deepEqual(columns.get(21).map((key, i) => ({
      id: `${columns.get(35)[i]}@${actors[columns.get(33)[i]]}`,
      key: bytes(key).toString(),
      value: [{ null: null }, { bool: false }, { bool: true }][columns.get(86)[i]],
    })), rows)
  }
})
