import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { Adapter } from "../runner/adapter.js"
import { inspectFile } from "../runner/format.js"
import { readCorpus } from "../runner/read-corpus.js"
import { reconstructBatch, reconstructDocument } from "../runner/read-reconstruction.js"
import { validateReadExchange } from "../runner/read-wire.js"
import { read, root } from "../runner/schema.js"

const seeds = [0, 42, 2147483647]
const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const identity = hex => digest(Buffer.from(hex, "hex").subarray(8))

test("corpus v1 pins the recipe and varies actors, keys and operations", () => {
  for (const seed of [-1, 2147483648, 1.2, NaN, Infinity, null, undefined, "42"])
    assert.throws(() => readCorpus(seed), /seed/)
  const { recipe } = readCorpus(42)
  assert.equal(digest(JSON.stringify(recipe)), "9fbf21f829a6341dd6b4f398fbd55b0a0d84f43d8c36fa81e58263ad619686b3")
  const bases = seeds.map(seed => readCorpus(seed).recipe[0].transactions[0])
  assert.equal(new Set(bases.map(t => t.actor)).size, seeds.length)
  assert.equal(new Set(bases.map(t => t.sets.at(-1)[0])).size, seeds.length)
  const siblings = seeds.map(seed => readCorpus(seed).recipe[0].transactions[1])
  assert.equal(new Set(siblings.map(t => t.start)).size, seeds.length)
  assert(new Set(siblings.map(t => t.sets[0][1])).size > 1)
})

for (const seed of seeds) test(`corpus seed ${seed}: replay every prefix through both routes and modes`, () => {
  const corpus = readCorpus(seed)
  const { version, recipe, vectors } = JSON.parse(JSON.stringify(corpus))
  assert.deepEqual({ version, seed, recipe, vectors }, readCorpus(seed))
  assert.equal(version, 1)
  assert.equal(new Set(vectors.map(v => `${v.id}:${v.route}`)).size, vectors.length)
  const [base, left, right, join] = recipe[0].transactions
  assert.deepEqual(recipe[1].transactions, [base, right, left, join])
  assert.deepEqual([base.parents, left.parents, right.parents, join.parents], [[], [0], [0], [1, 2]])
  assert.equal(join.actor, base.actor)
  assert.equal(join.seq, 2)
  assert(left.actor < right.actor && right.actor < base.actor)
  assert(left.start >= 128 && left.start === right.start)
  assert(left.sets.length >= 2 && left.sets.every(([, value]) => value === left.sets[0][1]))
  assert(base.sets.some(([key]) => Buffer.byteLength(key) >= 128))

  const prefixes = new Set()
  const get = (order, n, route) => vectors.find(v =>
    v.route === route && v.id === `corpus-v1-${seed}-${n < 2 ? "left-first" : order}-${n}`)
  const [a, b, c, d] = get("left-first", 4, "batch").data
  assert.deepEqual(get("right-first", 4, "batch").data, [a, c, b, d])
  for (const { order, transactions } of recipe) {
    const complete = get(order, transactions.length, "batch")
    const graph = {}, actors = {}, state = {}, tips = new Set()
    const hashes = complete.data.map(identity)
    for (let n = 0; n <= transactions.length; n++) {
      if (n) {
        const { actor, sets, parents } = transactions[n - 1]
        const hash = hashes[n - 1]
        const deps = parents.map(i => hashes[i]).sort()
        assert(!Object.hasOwn(graph, hash))
        graph[hash] = deps
        actors[hash] = actor
        tips.add(hash)
        for (const dep of deps) tips.delete(dep)
        for (const [key, value] of sets) {
          assert(!Object.hasOwn(state, key))
          state[key] = value === null ? { null: null } : { bool: value }
        }
      }
      const batch = get(order, n, "batch"), document = get(order, n, "document")
      assert.deepEqual(batch.data, complete.data.slice(0, n))
      prefixes.add(batch.id)
      if (n) {
        const { columns } = inspectFile(Buffer.from(document.data, "hex")).chunks[0]
        const keys = columns.get(21).map(hex => Buffer.from(hex, "hex").toString())
        assert(keys.includes("é") && keys.includes("e\u0301"))
        assert(keys.indexOf("\ue000") >= 0 && keys.indexOf("\ue000") < keys.indexOf("\u{10000}"))
      }
      for (const { route, data, expected, observation, trace } of [batch, document]) {
        assert.equal(expected, "valid")
        assert.deepEqual(observation, { state, actors, graph, heads: [...tips].sort(), objects: {}, conflicts: {} })
        const op = route === "batch" ? "readBatch" : "readDocument"
        const result = route === "batch" ? reconstructBatch(data) : reconstructDocument(data)
        assert.deepEqual(result, { observation, trace })
        validateReadExchange({ op, data, trace: false }, { ok: { observation } })
        validateReadExchange({ op, data, trace: true }, { ok: result })
      }
      assert.deepEqual(document.trace, batch.trace)
    }
  }
  assert.equal(prefixes.size, 8)
  assert.equal(vectors.length, 2 * prefixes.size)
})

test("pinned JavaScript independently imports the corpus and exports the same changes", async () => {
  const js = new Adapter(read(root + "versions.json").adapters.javascript)
  const doc = "a", actor = "aa"
  try {
    await js.hello()
    for (const seed of seeds) for (const { id, route, data, observation, trace } of readCorpus(seed).vectors) {
      await js.send({ op: "reset" })
      if (route === "document") await js.send({ op: "load", doc, actor, data })
      else {
        await js.send({ op: "create", doc, actor })
        await js.send({ op: "apply", doc, data })
      }
      const actual = await js.send({ op: "inspect", doc })
      for (const [key, value] of Object.entries(observation))
        assert.deepEqual(actual[key], value, `${id} ${route} ${key}`)
      const changes = await js.send({ op: "changes", doc, since: [] })
      assert.deepEqual(changes.sort(), Object.values(trace).map(t => t.bytes).sort(), `${id} ${route}`)
    }
  } finally { js.stop() }
})
