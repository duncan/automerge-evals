import { registerSuite } from "./registers.js"
import { verifyTextDocument } from "./text-document-witness.js"
import { textFileExchange } from "./text-documents.js"
import { groupDocumentVectors } from "./text-group-document-vectors.js"
import { groupModel } from "./text-groups.js"

function profile(caps) {
  if (["core", "text", "binary", "changes", "conflicts"].every(c => caps.includes(`${c}@1`))) return "core"
  // Groups through changes and files of single splices do not add up to this.
  if (["splices", "groups", "documents", "group-documents"].every(c => caps.includes(`root-text-${c}@1`))) return "text-group-documents"
}

const model = { ...groupModel, profile, verify: verifyTextDocument }

export function groupDocumentRoute(peers, v, order, writer, reader, session) {
  return textFileExchange(model, peers, v, order, writer, reader, session)
}

export function textGroupDocuments(name, adapter, seed) {
  return registerSuite({ suite: "text-group-documents", vectors: groupDocumentVectors, profile,
    route: groupDocumentRoute, variants: ["right-first"] }, name, adapter, seed)
}
