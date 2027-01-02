import { markGroupVectors } from "./mark-group-vectors.js"
import { markGroupEdit } from "./mark-model.js"
import { frameMarkedInputs, markedModel } from "./mark-splices.js"
import { markWriteProfile } from "./mark-writes.js"
import { registerSuite } from "./registers.js"
import { groupModel } from "./text-groups.js"
import { spliceBranch } from "./text-splices.js"

function profile(caps) {
  const offered = markWriteProfile(caps)
  if (offered === "core") return offered
  // Groups of plain splices and single marks do not add up to this.
  if (offered && caps.includes("root-text-mark-groups@1")) return "mark-groups"
}

// A group is one request and at most one change, as in text-groups. The display
// of marks is checked as for single edits, and only where a change is published.
const { mutations, checkDelta } = groupModel
const model = { ...markedModel, profile, editModel: markGroupEdit, mutations, checkDelta }

export function markedGroupInputs(seed) {
  return frameMarkedInputs(markGroupVectors(seed))
}

export function markGroupRoute(peers, v, variant, writer, reader, session) {
  return spliceBranch(model, peers, v, writer, reader, session)
}

export function markGroups(name, adapter, seed) {
  return registerSuite({ suite: "mark-groups", vectors: markedGroupInputs, profile, route: markGroupRoute,
    variants: ["fork"] }, name, adapter, seed)
}
