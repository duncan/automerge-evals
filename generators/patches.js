// Random checks of patches. This file predicts no patches, since implementations may choose different
// ones. It adds checkpoints to the schedules of other profiles, then requires that patches turn what
// one checkpoint observed into what another did.

export const PATCH_PROFILES = ["patches"]

// The schedules to build on. Without shared keys, seq needs no conflicts@1, so more adapters can run it.
// Automerge has two bugs in diffs, but not in the patches that a merge reports. So avoid diffs that go
// back to deleted text where Swift 0.7.2 can run (see patch-restored-text), and all diffs where several
// people set the same list item (automerge/automerge#1848, see patch-list-winner).
const SOURCES = [
  { profile: "seq", disjoint: true, diffs: "forward" },
  { profile: "core" },
  { profile: "seq", diffs: "none" },
  { profile: "marks" },
  { profile: "spans" },
  { profile: "conflicts", diffs: "none" },
]

// Every step that changes a document other than by a local edit can report its own patches.
const REPORTS = ["merge", "apply", "receive", "loadIncremental"]

export function generatePatches(pick, _profile, generate) {
  const { profile, disjoint, diffs } = pick(SOURCES)
  const { requires, steps } = generate(pick([...Array(100000).keys()]), { profile, disjoint })
  const out = []
  let names = 0
  // The current check of each document, and all checkpoints whose heads its history holds.
  const current = new Map()
  const known = new Map()
  function check(doc) {
    if (!current.has(doc)) {
      const as = "patch_base" + ++names
      out.push({ op: "check", doc, as })
      current.set(doc, as)
      known.get(doc).add(as)
    }
    return current.get(doc)
  }
  // Compare two checkpoints in either direction, including two that never followed each other.
  function diff(doc) {
    const checks = [...known.get(doc)]
    if (checks.length < 2 || diffs === "none") return
    let before = pick(checks)
    let after = pick(checks.filter((name) => name !== before))
    // Checkpoints are in the order in which they were made.
    if (diffs === "forward" && checks.indexOf(before) > checks.indexOf(after)) [before, after] = [after, before]
    out.push({ op: "diff", doc, before, after, as: "diff" + ++names })
  }
  // Patches come from one implementation, so it plays both sides.
  for (const { side, ...step } of steps) {
    const { op, doc, from, as, at, actor } = step
    if (actor) known.set(doc, new Set(known.get(from)))
    if (REPORTS.includes(op)) out.push({ ...step, patches: check(doc) })
    else out.push(step)
    if (from) known.set(doc, known.get(doc).union(known.get(from)))
    if (op === "edit" || REPORTS.includes(op)) {
      current.delete(doc)
      if (pick([true, false])) check(doc)
      if (pick([true, false, false])) diff(doc)
    }
    if (op === "check" && !at) {
      current.set(doc, as)
      known.get(doc).add(as)
    }
  }
  for (const doc of known.keys()) for (let n = 0; n < 3; n++) diff(doc)
  return { category: "patches", ...(requires && { requires }), steps: out }
}
