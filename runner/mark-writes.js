import { markedProfile, markedModel, frameMarkedInputs } from "./mark-splices.js"
import { markWriteVectors } from "./mark-write-vectors.js"
import { registerSuite } from "./registers.js"
import { spliceBranch } from "./text-splices.js"

export function markWriteProfile(caps) {
  const offered = markedProfile(caps)
  if (offered === "core") return offered
  if (offered === "mark-splices" && caps.includes("root-text-mark-writes@1")) return "mark-writes"
}

const model = { ...markedModel, profile: markWriteProfile }

export function markedWriteInputs(seed) {
  return frameMarkedInputs(markWriteVectors(seed))
}

export function markWriteRoute(peers, v, variant, writer, reader, session) {
  return spliceBranch(model, peers, v, writer, reader, session)
}

export function markWrites(name, adapter, seed) {
  return registerSuite({ suite: "mark-writes", vectors: markedWriteInputs, profile: markWriteProfile, route: markWriteRoute,
    variants: ["fork"] }, name, adapter, seed)
}
