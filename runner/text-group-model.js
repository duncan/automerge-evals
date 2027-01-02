// One unmarked root text, edited by a group of scalar splices per change.
// Histories branch and join as in text-model.js, which also creates the text.
import { author, intent, operations, project, textRow } from "./text-model.js"

// Resolve each splice against the text that the ones before it leave, and number
// all operations straight through. Nothing is merged, reordered or tidied away: a
// scalar typed and erased in one group keeps both of its operations. A group in
// which no splice does anything is no change.
//
// The author needs only the visible slots. A new scalar has a greater ID than any
// other child of its anchor, so it comes directly after that anchor.
export function groupEdit(history, actor, group, startOverride) {
  if (!Array.isArray(group) || !group.length) throw Error("expected a group of splices")
  return author(history, actor, project, ({ text, visible }, start) => {
    const slots = [...visible], ops = []
    for (const edit of group) {
      if (edit?.[0] !== "splice") throw Error("expected a splice of the text")
      const added = operations(text, intent({ text, visible: slots }, edit), actor, start + ops.length)
      const typed = added.filter(op => op.action === "insert").map(op => ({ id: op.id, scalar: op.value.str }))
      slots.splice(edit[2], edit[3], ...typed)
      ops.push(...added)
    }
    return ops
  }, textRow, startOverride)
}
