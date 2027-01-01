import { storedChange } from "./change-input.js"
import { markCut, markEdit } from "./mark-model.js"
import { display } from "./mark-read.js"
import { markSpliceVectors } from "./mark-splice-vectors.js"
import { registerSuite } from "./registers.js"
import { canonicalTextBatch, spliceBranch } from "./text-splices.js"

function profile(caps) {
  if (["core", "text", "marks", "spans", "changes", "conflicts"].every(c => caps.includes(`${c}@1`))) return "core"
  if (caps.includes("root-text-mark-read@1") && caps.includes("root-text-mark-splices@1")) return "mark-splices"
}

const model = {
  profile, project: markCut, editModel: markEdit, canonical: canonicalTextBatch,
  inspect: (cut, actual, required) => display(cut.observation, actual, required === "mark-splices"),
}

export function markedInputs(seed) {
  return markSpliceVectors(seed).map(v => {
    // Only the initial input is ours to frame. Every subsequent delivery
    // carries the actual checked export, including compressed changes.
    const input = v.base.map(({ bytes }) => bytes.length > 512 ? storedChange(bytes) : bytes)
    const plain = canonicalTextBatch(input)
    if (v.base.some((tx, i) => tx.bytes !== plain[i])) throw Error("marked input drift")
    return { ...v, input }
  })
}

export function markSpliceRoute(peers, v, variant, writer, reader, session) {
  return spliceBranch(model, peers, v, writer, reader, session)
}

export function markSplices(name, adapter, seed) {
  return registerSuite({ suite: "mark-splices", vectors: markedInputs, profile, route: markSpliceRoute,
    variants: ["fork"] }, name, adapter, seed)
}
