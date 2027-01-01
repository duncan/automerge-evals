// One root list of null, Boolean, integer and counter items, one operation per
// change. Slots, order and visible indices are those of list-model.js, and each
// item is a register as in counter-model.js, with its increments in place.
import { scalar } from "./counter-model.js"
import { editWithin, listCut } from "./list-model.js"

// Counting the list's creation too, this keeps every total exact in a Number.
const limit = 64
function bounded(history) {
  if (history.length > limit) throw Error(`expected at most ${limit} changes`)
  return history
}

// The register checks an increment's delta and that it has a counter to name.
const supports = ([action, , value]) => ["del", "inc"].includes(action) || (["insert", "put"].includes(action) && scalar(value))

export function listCounterCut(history) {
  return listCut(bounded(history))
}

// Edit the author's current view. Repeating a put at the limit is still a no-op.
export function listCounterEdit(history, actor, edit, startOverride = undefined) {
  return bounded(editWithin(supports, bounded(history), actor, edit, startOverride))
}
