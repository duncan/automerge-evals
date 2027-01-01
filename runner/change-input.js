import { chunk, Cursor } from "./format.js"

// Deterministic raw DEFLATE: a final stored block, deliberately larger than
// the uncompressed body. Reuse the type-1 checksum, not a digest of the block.
export function storedChange(hex, emptyFirst = false) {
  const c = new Cursor(Buffer.from(hex, "hex"))
  c.take(4)
  const checksum = c.take(4)
  if (c.take(1)[0] !== 1) throw Error("expected a type-1 change")
  const body = c.sized(), n = body.length
  if (!c.done || !n || n > 65535) throw Error("expected a single small change")
  const block = Buffer.alloc(5)
  block[0] = 1
  block.writeUInt16LE(n, 1)
  block.writeUInt16LE(65535 - n, 3)
  // Optionally put a non-final empty stored block before the data block.
  const prefix = emptyFirst ? Buffer.from([0, 0, 0, 255, 255]) : Buffer.alloc(0)
  return chunk(2, Buffer.concat([prefix, block, body]), { checksum }).toString("hex")
}
