// One root text with marks. Each change is one scalar splice, mark or unmark, or
// an ordered group of them. Histories branch and join as in text-model.js.
//
// A mark is a pair of slots in the text's own sequence, before and after what it
// covers. Concurrent edits place their slots among these like any others. What
// the text shows follows only from the slots that the changes record. The
// choice of a gap for new slots is a separate matter, see gap.
import { author, compare, cut, exact, head, intent, operations, place, replay, textRow } from "./text-model.js"

// A report names a mark again in each run, so short histories can have long
// reports. Charge this much at most for a cut: for each visible scalar and each
// mark it shows, 32 and the UTF-8 bytes of the name and of a string value.
const reportLimit = 131072
const charge = ({ name, value }) => 32 + Buffer.byteLength(name) + Buffer.byteLength(value.str ?? "")

const isText = slot => slot.scalar !== undefined
const isBegin = slot => slot.name !== undefined

const scalarsOf = slots => slots.filter(slot => isText(slot) && !slot.deleted)

// Apply one operation on the text to its slots, in place.
function apply(slots, op, actor, counter) {
  const find = (elem, accept = () => true) => {
    const at = slots.findIndex(slot => slot.id === elem)
    if (at < 0 || !accept(slots[at])) throw Error("expected an element inserted earlier")
    return at
  }
  if (op.action === "del") {
    slots[find(op.elem, isText)].deleted = true
    return
  }
  const slot = { id: op.id, actor, counter }
  if (op.action === "insert") Object.assign(slot, { scalar: op.value.str, deleted: false })
  if (op.action === "markBegin") Object.assign(slot, { name: op.name, value: op.value, expand: op.expand })
  // An end names no mark. It closes the one that the operation before it began.
  if (op.action === "markEnd") Object.assign(slot, { begin: slots[find(`${counter - 1}@${actor}`, isBegin)], expand: op.expand })
  place(slots, slot, op.elem === head ? -1 : find(op.elem))
}

function project(history) {
  const slots = []
  let text
  const past = replay(history, (op, actor, counter) => {
    if (op.action === "makeText") {
      if (text) throw Error("expected a single text")
      text = op
      return
    }
    if (op.object !== text?.id) throw Error("expected an operation on the text")
    apply(slots, op, actor, counter)
  })
  return { text, slots, visible: scalarsOf(slots), ...past }
}

// Each visible scalar with the marks it shows, from least to greatest name. Of
// the marks with one name over a scalar, the one with the greatest ID alone
// counts. If its value is null, there is no mark, whatever lies beneath it.
function shownMarks(slots) {
  const open = new Set(), cells = []
  let charged = 0
  for (const slot of slots) {
    if (isBegin(slot)) open.add(slot)
    else if (slot.begin) open.delete(slot.begin)
    else if (!slot.deleted) {
      const winners = new Map()
      for (const mark of open) {
        const other = winners.get(mark.name)
        if (!other || compare(mark, other) > 0) winners.set(mark.name, mark)
      }
      const shown = [...winners.values()].filter(({ value }) => !Object.hasOwn(value, "null"))
      for (const mark of shown) charged += charge(mark)
      if (charged > reportLimit) throw Error(`expected a report charged at most ${reportLimit}`)
      cells.push({ scalar: slot.scalar, shown: shown.map(({ name, value }) => [name, value]).sort(([a], [b]) => a < b ? -1 : 1) })
    }
  }
  return cells
}

// Join neighbors that show the same value of one name, and then of every name.
function formatting(slots) {
  const marks = [], spans = [], latest = new Map()
  let before
  for (const [index, { scalar, shown }] of shownMarks(slots).entries()) {
    for (const [name, value] of shown) {
      const run = latest.get(name)
      if (run?.end === index && same(run.value, value)) run.end++
      else {
        latest.set(name, { name, start: index, end: index + 1, value: { ...value } })
        marks.push(latest.get(name))
      }
    }
    if (before && same(before, shown)) spans.at(-1).text += scalar
    else {
      const values = Object.fromEntries(shown.map(([name, value]) => [name, { ...value }]))
      spans.push({ text: scalar, ...(shown.length && { marks: values }) })
    }
    before = shown
  }
  return { marks, spans }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// The observation of the text, with marks and spans in the normal form of
// canonicalMarks and canonicalSpans in evaluate.js. Either is empty if there is
// nothing to report.
export function markCut(history) {
  const view = project(history), { batch, observation } = cut(history, view)
  const [path] = Object.keys(observation.objects), { marks, spans } = formatting(view.slots)
  const report = list => list.length ? { [path]: list } : {}
  return { batch, observation: { ...observation, marks: report(marks), spans: report(spans) } }
}

// The slot that a new one follows, for a position in the visible text. Deleted
// scalars and marks can lie in the same gap. A pinned observation, not a rule
// for editors: of a begin that expands and an end that does not, follow the last
// one before the next visible scalar, but never stop between a begin that
// expands and its end. Without one, follow the visible scalar before the gap.
function gap({ slots, visible }, index) {
  const previous = visible[index - 1], next = visible[index]
  const stops = []
  for (const slot of slots.slice(previous ? slots.indexOf(previous) + 1 : 0, next && slots.indexOf(next))) {
    if (isText(slot)) continue
    const begin = stops.indexOf(slot.begin)
    if (begin >= 0) stops.length = begin
    else if (slot.expand === isBegin(slot)) stops.push(slot)
  }
  return (stops.at(-1) ?? previous)?.id ?? head
}

// The value and expand setting of a mark or unmark, checked against the view.
function request({ text, visible }, [action, path, start, end, name, ...rest]) {
  const value = action === "mark" ? rest.shift() : { null: null }
  const [expand] = rest
  if (!Array.isArray(path) || path.length !== 1 || !text || path[0] !== text.key) throw Error("expected a mark on the text")
  if (![start, end].every(Number.isInteger) || start < 0 || start > end || end > visible.length) {
    throw Error("expected a range within the text")
  }
  if (!name || !exact(name)) throw Error("expected a mark name")
  const [[tag, content] = [], ...others] = Object.entries(value ?? {})
  if (others.length || !(tag === "null" && content === null || tag === "bool" && typeof content === "boolean" ||
      tag === "str" && exact(content))) throw Error("expected null, a boolean or a string")
  if (rest.length !== 1 || !["before", "after", "both", "none"].includes(expand)) throw Error("expected an expand setting")
  return { start, end, name, value: { [tag]: content }, before: ["before", "both"].includes(expand), after: ["after", "both"].includes(expand) }
}

function markOperations(view, edit, actor, counter) {
  const { start, end, name, value, before, after } = request(view, edit)
  // Nothing can join an empty range that expands at neither edge.
  if (start === end && !before && !after) return []
  const id = `${counter}@${actor}`, object = view.text.id
  return [
    { id, action: "markBegin", object, elem: gap(view, start), name, value, expand: before, pred: [] },
    // The end of an empty range follows its begin, not the gap they share.
    { id: `${counter + 1}@${actor}`, action: "markEnd", object, elem: start === end ? id : gap(view, end), expand: after, pred: [] },
  ]
}

function write(view, edit, actor, start) {
  if (["mark", "unmark"].includes(edit[0])) return markOperations(view, edit, actor, start)
  const plan = intent(view, edit)
  return operations(view.text, plan.create === undefined ? { ...plan, anchor: gap(view, edit[2]) } : plan, actor, start)
}

// Both halves of a mark have action 7. Only the begin has a name, which tells
// it from the end even if its value is null too.
function markRow({ action, name, value, expand }) {
  const raw = value?.str ? Buffer.from(value.str) : Buffer.alloc(0)
  const meta = value?.str !== undefined ? raw.length * 16 + 6 : value?.bool === undefined ? 0 : value.bool ? 2 : 1
  return { insert: true, action: 7, meta, value: raw.toString("hex"), expand, ...(action === "markBegin" && { name }) }
}
const describe = op => op.action.startsWith("mark") ? markRow(op) : textRow(op)

// Only what is published must fit in a report. A join can also exceed the limit,
// which markCut then refuses.
function publish(history, actor, write) {
  const next = author(history, actor, project, write, describe)
  shownMarks(project(next).slots)
  return next
}

export function markEdit(history, actor, edit) {
  return publish(history, actor, (view, start) => write(view, edit, actor, start))
}

// Write a group of splices, marks and unmarks of an existing text as one change.
// Each edit sees the text, slots and deletions that the ones before it leave, and
// operations are numbered straight through. Nothing is merged, reordered or
// tidied away, and nobody sees a state in between. A group in which no edit does
// anything is no change. A request may limit its edits, but a change does not record
// how many there were, so the model has no such limit.
export function markGroupEdit(history, actor, group) {
  if (!Array.isArray(group) || !group.length) throw Error("expected a group of edits")
  return publish(history, actor, ({ text, slots }, start) => {
    const ops = []
    for (const edit of group) {
      if (!["splice", "mark", "unmark"].includes(edit?.[0])) throw Error("expected a splice, mark or unmark of the text")
      const from = start + ops.length, added = write({ text, slots, visible: scalarsOf(slots) }, edit, actor, from)
      added.forEach((op, i) => apply(slots, op, actor, from + i))
      ops.push(...added)
    }
    return ops
  })
}
