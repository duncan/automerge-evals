import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { syncBuiltinESMExports } from "node:module"
import zlib, { constants, deflateRawSync, deflateSync } from "node:zlib"
import { canonicalChangeBatch } from "../runner/compressed-change-witness.js"
import { reconstructBatch } from "../runner/read-reconstruction.js"
import scalar from "../fixtures/atomic-02-null-bool.json" with { type: "json" }
import text from "../fixtures/atomic-12-compressed.json" with { type: "json" }

const MiB = 1024 * 1024
// Framing written here rather than taken from the runner, which the witness shares.
function size(n) {
  const out = []
  for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128)
  return Buffer.from([...out, n])
}
const sum = (type, body, length = size(body.length)) =>
  createHash("sha256").update(Buffer.concat([Buffer.from([type]), length, body])).digest().subarray(0, 4)
const file = (type, data, checksum, length = size(data.length)) =>
  Buffer.concat([Buffer.from("856f4a83", "hex"), checksum, Buffer.from([type]), length, data]).toString("hex")
const plain = body => file(1, body, sum(1, body))
const packed = (body, options) => file(2, deflateRawSync(body, options), sum(1, body))
const refuses = (input, kind, message, label) => assert.throws(() => canonicalChangeBatch(input), { kind, message }, label)
const invalid = (hex, message, label) => refuses([hex], "invalid", message, label)

const small = scalar.payload.changes[0], large = text.payload.changes[0]
const bodyOf = (hex, header) => Buffer.from(hex, "hex").subarray(header)
const [smallBody, largeBody] = [bodyOf(small, 10), bodyOf(large, 11)]
// The pinned Rust change in `large`, compressed by Python's zlib and framed by hand.
const foreign = "856f4a83339cd40e02d401ad8e414ec3301045c7a92d41770895f59c0041690bea8eae59b168d78e335496123bb29dd26cc83d4ab800a7ec54554f906ee6ff19fdf97a20fe850080b15099ba53f73793dbd968a5d66ad3cb7a04a297701a02b2df93fb81ec204527735fb4c0e75e7692a563fff0611de1d3f312df9be42b0a5b42e3cba6723ab0a9ea40315aef509b64773a51449dfb1de174bec0bce5fd717cae982ef1936ae248813185c6a42610d29e82b191df82fec682be4a0eb01a5f58b745539276657be978198e31bb02c67c38c6e20a18afc331de0661fc493802"

test("plain and compressed changes give the same canonical chunks, in the order supplied", () => {
  assert.deepEqual([plain(smallBody), plain(largeBody)], [small, large])
  assert.deepEqual(canonicalChangeBatch([]), [])
  const input = [foreign, small, packed(smallBody), large, foreign], before = [...input]
  assert.deepEqual(canonicalChangeBatch(input), [large, small, small, large, large])
  assert.deepEqual(input, before)
  // The compressor's choices do not matter, even when its output is larger.
  for (const options of [{ level: 0 }, { level: 9 }, { strategy: constants.Z_FIXED }, { strategy: constants.Z_HUFFMAN_ONLY }]) {
    assert.deepEqual(canonicalChangeBatch([packed(smallBody, options), packed(largeBody, options)]), [small, large])
  }
  // The earlier reader still refuses a compressed change, but not its canonical twin.
  assert.throws(() => reconstructBatch([packed(smallBody)]), { kind: "unsupported", message: "compressed change" })
  assert.deepEqual(reconstructBatch(canonicalChangeBatch([packed(smallBody)])), reconstructBatch([small]))
})

test("the body is not parsed, and every length is encoded exactly", () => {
  // None of these is a change. Lengths cross each LEB boundary and Node's 16 KiB buffers.
  for (const n of [0, 1, 127, 128, 16383, 16384, 16385, 32768]) {
    const body = Buffer.alloc(n, 0xff)
    assert.deepEqual(canonicalChangeBatch([plain(body), packed(body)]), [plain(body), plain(body)], `${n}`)
  }
})

test("the checksum covers the canonical type-1 chunk, never type 2 as stored", () => {
  const data = deflateRawSync(largeBody)
  assert.deepEqual(canonicalChangeBatch([file(2, data, sum(1, largeBody))]), [large])
  for (const [label, checksum] of [
    ["type 2 as stored", sum(2, data)], ["type 1 over stored data", sum(1, data)],
    ["type 2 over expanded data", sum(2, largeBody)], ["zero", Buffer.alloc(4)],
  ]) invalid(file(2, data, checksum), "chunk-checksum", label)
  for (const hex of [small, foreign]) for (let i = 8; i < 16; i++) {
    invalid(hex.slice(0, i) + (parseInt(hex[i], 16) ^ 1).toString(16) + hex.slice(i + 1), "chunk-checksum", `digit ${i}`)
  }
  invalid(file(1, smallBody, sum(2, smallBody)), "chunk-checksum")
  // One bad chunk refuses the whole batch.
  refuses([small, foreign, file(2, data, sum(2, data))], "invalid", "chunk-checksum")
})

test("each entry is exactly one type 1 or type 2 chunk with the shortest length", () => {
  for (const hex of [small, foreign]) {
    for (let n = 0; n < hex.length; n += 2) invalid(hex.slice(0, n), "unexpected end of data", `cut to ${n / 2}`)
    for (const extra of ["00", small, foreign]) invalid(hex + extra, "expected exactly one chunk")
    invalid("00" + hex.slice(2), "chunk-magic")
  }
  for (const type of [0, 3, 4, 0x81, 0xff]) invalid(file(type, smallBody, sum(type, smallBody)), "expected chunk type 1 or 2", `${type}`)
  // Repair the checksum of the longer form too, so only its length is at fault.
  for (const [type, data, body] of [[1, smallBody, smallBody], [2, deflateRawSync(smallBody), smallBody]]) {
    const long = Buffer.from([data.length | 128, 0])
    for (const checksum of [sum(1, body), sum(1, body, Buffer.from([body.length | 128, 0]))]) {
      invalid(file(type, data, checksum, long), "leb-shortest")
    }
    invalid(file(type, data, sum(1, body), Buffer.from([...Array(9).fill(255), 2])), "leb-64-bit")
    invalid(file(type, data, sum(1, body), Buffer.alloc(11, 255)), "integer does not end")
    invalid(file(type, data, sum(1, body), Buffer.from([...Array(9).fill(255), 1])), "unexpected end of data")
  }
})

test("compressed data is exactly one complete raw DEFLATE stream", () => {
  // A whole number of Node's output buffers could hide a missing end.
  for (const body of [smallBody, largeBody, Buffer.alloc(16384)]) for (const level of [0, 9]) {
    const whole = deflateRawSync(body, { level }), stored = data => file(2, data, sum(1, body))
    const step = Math.ceil(whole.length / 256)
    for (let n = 0; n < whole.length; n += step) invalid(stored(whole.subarray(0, n)), "malformed compressed change", `cut to ${n}`)
    invalid(stored(whole.subarray(0, -1)), "malformed compressed change")
    for (const extra of [Buffer.from([0]), deflateRawSync(""), whole]) {
      invalid(stored(Buffer.concat([whole, extra])), "trailing data in compressed change")
    }
    invalid(stored(deflateSync(body)), "malformed compressed change") // with a zlib header
  }
  invalid(file(2, Buffer.from([7]), sum(1, smallBody)), "malformed compressed change") // reserved block type
  invalid(file(2, smallBody, sum(1, smallBody)), "malformed compressed change") // not compressed at all
})

test("only an array of at most 64 lowercase hex strings is read", () => {
  for (const input of [undefined, null, small, { length: 0 }, new Set([small])]) refuses(input, "invalid", "expected change array")
  for (const entry of [undefined, null, 1, [small], Buffer.from(small, "hex"), small.slice(1)]) invalid(entry, "expected hex byte string")
  refuses(Array(1), "invalid", "expected hex byte string")
  for (const hex of [small.toUpperCase(), "zz" + small.slice(2), ` ${small} `]) invalid(hex, "expected lowercase hex")
  assert.equal(canonicalChangeBatch(Array(64).fill(foreign)).length, 64)
  refuses(Array(65).fill(foreign), "unsupported", "change count exceeds 64")
  refuses(Array(65).fill(""), "unsupported", "change count exceeds 64")
})

test("the whole batch stays within 1 MiB as stored", () => {
  const limit = `stored batch size exceeds ${MiB}`
  const header = 9 + 3 // magic, checksum, type and a three-byte length
  const rest = Buffer.alloc(MiB - small.length / 2 - header)
  assert.deepEqual(canonicalChangeBatch([small, plain(rest)]), [small, plain(rest)])
  const over = plain(Buffer.alloc(rest.length + 1))
  for (const batch of [[small, over], [over, small]]) refuses(batch, "unsupported", limit)
  // Stored blocks make type 2 larger than its canonical form, which alone would fit.
  const body = Buffer.alloc(MiB - header), stored = packed(body, { level: 0 })
  assert.equal(plain(body).length / 2, MiB)
  assert(stored.length / 2 > MiB)
  refuses([stored], "unsupported", limit)
  // The total is checked before any entry is read.
  refuses(["zz", "00".repeat(MiB)], "unsupported", limit)
})

test("the whole batch stays within 1 MiB in canonical form", () => {
  const limit = `canonical batch size exceeds ${MiB}`, header = 9 + 3
  const exact = Buffer.alloc(MiB - header), over = Buffer.alloc(exact.length + 1)
  assert.deepEqual(canonicalChangeBatch([packed(exact)]), [plain(exact)])
  refuses([packed(over)], "unsupported", limit)
  // Plain and compressed changes draw on the same budget, in either order.
  const rest = Buffer.alloc(MiB - small.length / 2 - header)
  for (const first of [small, packed(smallBody)]) {
    assert.equal(canonicalChangeBatch([first, packed(rest)]).join("").length / 2, MiB)
    assert.equal(canonicalChangeBatch([packed(rest), first]).join("").length / 2, MiB)
    refuses([first, packed(exact)], "unsupported", limit)
    refuses([packed(exact), first], "unsupported", limit)
  }
  // Each of these fits alone, and together they are small as stored.
  const many = Array(64).fill(packed(Buffer.alloc(16384)))
  assert(many.join("").length / 2 < 8192)
  refuses(many, "unsupported", limit)
  refuses([packed(Buffer.alloc(8 * MiB))], "unsupported", limit)
  // Every call starts with a full budget.
  assert.deepEqual(canonicalChangeBatch([packed(exact)]), [plain(exact)])
})

test("unexpected failures escape without a refusal kind", () => {
  const original = zlib.inflateRawSync
  const failures = [Object.assign(Error("no memory"), { code: "Z_MEM_ERROR" }), new TypeError("bug")]
  try {
    for (const failure of failures) {
      zlib.inflateRawSync = () => { throw failure }
      syncBuiltinESMExports()
      assert.throws(() => canonicalChangeBatch([foreign]), error => error === failure && !("kind" in error))
    }
  } finally {
    zlib.inflateRawSync = original
    syncBuiltinESMExports()
  }
  assert.deepEqual(canonicalChangeBatch([foreign]), [large])
})
