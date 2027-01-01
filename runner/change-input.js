import { chunk, Cursor } from "./format.js"

// Deterministic raw DEFLATE: a final stored block, deliberately larger than
// the uncompressed body. Reuse the type-1 checksum, not a digest of the block.
export function storedChange(hex, emptyFirst = false) {
