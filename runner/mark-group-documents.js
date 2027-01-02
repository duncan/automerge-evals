import { verifyMarkDocument } from "./mark-document-witness.js"
import { extraMarkGroupDocumentVectors } from "./mark-group-document-vectors.js"
import { markedGroupInputs } from "./mark-groups.js"
import { markGroupEdit } from "./mark-model.js"
import { frameMarkedInputs, markedModel } from "./mark-splices.js"
import { markWriteProfile } from "./mark-writes.js"
import { registerSuite } from "./registers.js"
import { textFileExchange } from "./text-documents.js"
import { groupModel } from "./text-groups.js"

function profile(caps) {
  if (markWriteProfile(caps) === "core" && caps.includes("binary@1")) return "core"
  // Groups through changes and files of single marks do not add up to this.
  // General editing without binary support stays in the narrow profile.
  if (["read", "splices", "writes", "groups", "documents", "group-documents"].every(c => caps.includes(`root-text-mark-${c}@1`))) return "mark-group-documents"
}

// A group is one request and at most one change, before and after each file.
const { mutations, checkDelta } = groupModel
const model = { ...markedModel, profile, editModel: markGroupEdit, mutations, checkDelta, verify: verifyMarkDocument }

export function markGroupDocumentVectors(seed) {
  return [...markedGroupInputs(seed), ...frameMarkedInputs(extraMarkGroupDocumentVectors(seed))]
}

export function markGroupDocumentRoute(peers, v, order, writer, reader, session) {
  return textFileExchange(model, peers, v, order, writer, reader, session)
}

export function markGroupDocuments(name, adapter, seed) {
  return registerSuite({ suite: "mark-group-documents", vectors: markGroupDocumentVectors, profile,
    route: markGroupDocumentRoute, variants: ["right-first"] }, name, adapter, seed)
}
