import { compare } from "./evaluate.js"
import { registerSuite } from "./registers.js"
import { groupEdit } from "./text-group-model.js"
import { groupVectors } from "./text-group-vectors.js"
import { spliceBranch, textModel } from "./text-splices.js"

function profile(caps) {
  const offered = textModel.profile(caps)
  if (offered === "core") return offered
  // Single splices alone say nothing about several in one change.
  if (offered && caps.includes("root-text-groups@1")) return "text-groups"
}

// Count first. A group split into several changes is a different fault from one
// change with other bytes, and the path in the report tells them apart.
function checkDelta(expected, actual) {
  compare(expected.length, actual.length, "$/delta/length")
  compare(expected, actual, "$/delta")
}

// Each edit of a vector is a whole group, sent as one request and predicted as
// at most one change.
export const groupModel = { ...textModel, profile, editModel: groupEdit, mutations: group => group, checkDelta }

export function groupRoute(peers, v, variant, writer, reader, session) {
  return spliceBranch(groupModel, peers, v, writer, reader, session)
}

export function textGroups(name, adapter, seed) {
  return registerSuite({ suite: "text-groups", vectors: groupVectors, profile, route: groupRoute,
    variants: ["fork"] }, name, adapter, seed)
}
