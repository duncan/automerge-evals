import { test } from "node:test"
import assert from "node:assert/strict"
import { RULES } from "../generators/format-rules.js"
import { changeBody, chunk, inspectFile, rle, sleb, uleb } from "../runner/format.js"
import { check, render } from "../runner/format-results.js"
import { read, root } from "../runner/schema.js"

const hex = (b) => b.toString("hex")

test("the writer matches the examples in the draft", () => {
  assert.equal(hex(rle([0, 0, 0, null, null, 1, 2, 3], uleb)), "030000027d010203")
  assert.equal(hex(rle([0, 1, 2, 2, 2], uleb)), "7e00010302")
  for (const [n, bytes] of [[63, "3f"], [64, "c000"], [-64, "40"], [-65, "bf7f"], [-8192, "8040"]])
    assert.equal(hex(sleb(n)), bytes)
  assert.equal(hex(uleb(16383)), "ff7f")
})

test("the reader accepts every valid file and names the broken rule in the others", () => {
  assert.equal(new Set(RULES.map((r) => r.id)).size, RULES.length)
  for (const r of RULES) {
    assert(r.read || r.untested, r.id)
    for (const c of r.read ?? []) {
      const { broken } = inspectFile(c.bytes)
      if ("state" in c) assert.deepEqual([...broken], [], r.id + ": " + c.name)
      // Rules without a write check may be beyond this reader.
      else if (r.write) assert(broken.has(r.id), r.id + ": " + c.name)
    }
  }
})

test("the reader agrees with files that Automerge wrote", () => {
  for (const id of ["atomic-08-map-nested", "atomic-11-multi-actor", "atomic-12-compressed", "atomic-13-marks", "atomic-14-blocks"]) {
    const { payload } = read(root + "fixtures/" + id + ".json")
    const { broken, chunks } = inspectFile(Buffer.from(payload.document, "hex"))
    assert.deepEqual([...broken], [], id)
    const hashes = payload.changes.map((c) => inspectFile(Buffer.from(c, "hex")).chunks[0].hash)
    for (const head of chunks[0].heads) assert(hashes.includes(head), id)
  }
})

test("a build that accepts everything is reported, not excused", async () => {
  const peer = `
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const {op}=JSON.parse(line)
      console.log(JSON.stringify({ok:op==="hello"?{version:"1",protocol:2,capabilities:["core@1"]}:
        op==="save"?"856f4a83b81a95440004" + "00000000":op==="changes"?[]:null}))
    })`
  const rules = RULES.filter((r) => ["chunk-magic", "head-order"].includes(r.id))
  const definition = { command: [process.execPath, "--input-type=commonjs", "-e", peer], version: "1", family: "lib" }
  const found = await check(definition, rules.map((r) => ({ ...r, read: r.read?.filter((c) => !("state" in c)) })))
  assert.deepEqual(found.get("chunk-magic"), [{ difference: "accepts", name: "wrong magic bytes" }])
  const table = render(new Map([["Lib 1", found]]), rules)
  assert.match(table, /`chunk-magic` \| read, write \| accepts \|/)
  assert.match(table, /1 of 2/)
})

test("the reader finds a repeated column anywhere and refuses an endless run", () => {
  const file = (edit) => chunk(1, changeBody([{ key: "x" }], { edit }))
  const repeated = inspectFile(file((list) => [...list, list.find(([spec]) => spec === 66)]))
  assert(repeated.broken.has("column-unique") && repeated.broken.has("column-order"))
  for (const [spec, run] of [[52, uleb(2 ** 40)], [66, Buffer.concat([sleb(0), uleb(2 ** 40)])]])
    assert.match(inspectFile(file((list) => list.map((c) => (c[0] === spec ? [spec, run] : c)))).broken.error, /too long/)
})
