// Put a batch of changes, each plain (type 1) or compressed (type 2), in canonical
// type-1 form. This checks only the envelope. Nothing in the body is parsed, so a
// result is not evidence of a valid change: compare it with an independent model.
import { inflateRawSync } from "node:zlib"
import { chunk } from "./format.js"
import { bounded, cursor, hexSize, invalid, unsupported } from "./read-reconstruction.js"

const MAX_BYTES = 1024 * 1024
const MAX_CHANGES = 64

// Node ignores bytes after the final DEFLATE block, so compare what it consumed.
// Of its errors, only those about the stream or the limit concern the input.
function inflate(bytes, limit, exceeded) {
  let result
  try {
    // One more than the limit, since Node takes no limit of zero.
    result = inflateRawSync(bytes, { info: true, maxOutputLength: limit + 1 })
  } catch (error) {
    if (error.code === "ERR_BUFFER_TOO_LARGE") exceeded()
    if (["Z_DATA_ERROR", "Z_BUF_ERROR"].includes(error.code)) invalid("malformed compressed change")
    throw error
  }
  if (result.engine.bytesWritten !== bytes.length) invalid("trailing data in compressed change")
  return result.buffer
}

// The limit applies twice: to all chunks as stored, before any is read, and to all
// chunks as returned, so that compressed input cannot expand past it.
export function canonicalChangeBatch(hexes) {
  if (!Array.isArray(hexes)) invalid("expected change array")
  bounded(hexes.length, MAX_CHANGES, "change count")
  let stored = 0
  for (const hex of hexes) stored = bounded(stored + hexSize(hex), MAX_BYTES, "stored batch size")

  let remaining = MAX_BYTES
  const exceeded = () => unsupported(`canonical batch size exceeds ${MAX_BYTES}`)
  const canonical = []
  for (const hex of hexes) {
    if (/[^0-9a-f]/.test(hex)) invalid("expected lowercase hex")
    const c = cursor(Buffer.from(hex, "hex"))
    if (c.take(4).toString("hex") !== "856f4a83") invalid("chunk-magic")
    const checksum = c.take(4)
    const type = c.take(1)[0]
    const data = c.sized()
    if (!c.done) invalid("expected exactly one chunk")
    if (type !== 1 && type !== 2) invalid("expected chunk type 1 or 2")
    const bytes = chunk(1, type === 2 ? inflate(data, remaining, exceeded) : data)
    if (bytes.length > remaining) exceeded()
    remaining -= bytes.length
    // Both types carry the checksum of the type-1 chunk, never of type 2 as stored.
    if (!checksum.equals(bytes.subarray(4, 8))) invalid("chunk-checksum")
    canonical.push(bytes.toString("hex"))
  }
  return canonical
}
