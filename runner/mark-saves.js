import { verifyMarkDocument } from "./mark-document-witness.js"
import { extraMarkSaveVectors } from "./mark-save-vectors.js"
import { frameMarkedInputs, markedModel } from "./mark-splices.js"
import { markedWriteInputs, markWriteProfile } from "./mark-writes.js"
import { registerSuite } from "./registers.js"
import { textFileExchange } from "./text-documents.js"

function profile(caps) {
  if (markWriteProfile(caps) === "core" && caps.includes("binary@1")) return "core"
  // General editing without binary support does not entitle a narrow file
  // writer to the general profile's looser display representation.
  if (["read", "splices", "writes", "documents", "saves"].every(c => caps.includes(`root-text-mark-${c}@1`))) return "mark-saves"
}

const model = { ...markedModel, profile, verify: verifyMarkDocument }

export function markSaveVectors(seed) {
  return [...markedWriteInputs(seed), ...frameMarkedInputs(extraMarkSaveVectors(seed))]
}

export function markSaveRoute(peers, v, order, writer, reader, session) {
  return textFileExchange(model, peers, v, order, writer, reader, session)
}

export function markSaves(name, adapter, seed) {
  return registerSuite({ suite: "mark-saves", vectors: markSaveVectors, profile,
    route: markSaveRoute, variants: ["right-first"] }, name, adapter, seed)
}
