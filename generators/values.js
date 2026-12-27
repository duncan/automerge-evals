// Shared scalar keys for APIs that return a set of values without operation IDs.
import { Candidates, valueOf } from "./conflicts.js"
import { CHOICE } from "./cursors.js"

export function generateValues(pick, profile) {
  const history = profile === "pastvalues"
  const steps = []
  const add = (op, doc, fields) => steps.push({ op, doc, ...fields })
  // The original checks predict candidates and (separately) the reference winner. Re-reading
  // the same heads must reproduce the entire observation, including the exact change graph.
  function revisit(doc, ...names) {
    if (!history) return
    for (const at of names) {
      const { expect } = steps.find((step) => step.as === at)
      add("check", doc, { as: doc + "-at-" + at, at, same: at, expect: structuredClone(expect) })
    }
  }
  const keys = ["title", "status"]
  const writers = pick([2, 3, 4])
  const actors = ["aa", "bb", "cc", "dd"]
  const takeActor = () => actors.splice(pick([...actors.keys()]), 1)[0]
  const first = takeActor()
  const reader = pick(["01", "ee"])
  const values = new Candidates()
  const scalar = (n) => pick([{ str: "v" + n }, { int: String(n) }, { bytes: "0" + n }])
  function check(doc, as, model, headCount, changeCount) {
    const state = {}
    const conflictValues = {}
    for (const key of keys) {
      const found = model.at(key).map(valueOf)
      if (!found.length) continue
      state[key] = found.at(-1)
      const unique = [...new Map(found.map((v) => [JSON.stringify(v), v])).values()]
      if (unique.length > 1) conflictValues["/" + key] = unique
    }
    // The set follows from causality. Choosing its visible member is a reference convention.
    add("check", doc, { as, expect: { conflictValues, headCount, changeCount } })
    add("check", doc, { as: as + "Winner", expect: { state }, ...(Object.keys(conflictValues).length && CHOICE) })
  }

  add("create", "a", { actor: first })
  add("edit", "a", { do: keys.map((key) => ["put", [key], { str: "base" }]) })
  // Fork everyone before any branch writes. The order of the puts changes the winning clocks.
  const branches = [{ doc: "a", actor: first }]
  while (branches.length < writers) {
    const doc = "peer" + branches.length
    const actor = takeActor()
    add("fork", doc, { from: "a", actor })
    branches.push({ doc, actor })
  }
  // Equal assignments still contribute separate heads, not extra set entries.
  const shared = scalar(1)
  for (const [i, { doc, actor }] of branches.entries()) {
    const branch = new Candidates()
    const status = i === 0 || pick([true, false]) ? shared : scalar(i + 1)
    const edits = [["title", scalar(i + 1)], ["status", status]]
    if (pick([true, false])) edits.reverse()
    edits.forEach(([key, value], j) => branch.set(key, value, 3 + j, actor))
    values.merge(branch)
    add("edit", doc, { do: edits.map(([key, value]) => ["put", [key], value]) })
  }
  for (const { doc } of branches.slice(1)) add("merge", "a", { from: doc })
  check("a", "merged", values, writers, writers + 1)
  add("save", "a", { as: "snapshot" })
  add("load", "b", { side: "reader", actor: reader, data: "snapshot" })
  add("check", "b", { as: "loaded", same: "merged" })

  // Each side resolves only the title. Crossing the two resolutions must bring back just those
  // two candidates, not any of the superseded titles. The status assignments survive throughout.
  const crossed = new Candidates()
  for (const [doc, actor, value] of [["a", first, scalar(5)], ["b", reader, scalar(6)]]) {
    const local = values.clone()
    local.set("title", value, 5, actor)
    add("edit", doc, { do: [["put", ["title"], value]] })
    check(doc, "partial-" + doc, local, 1, writers + 2)
    revisit(doc, "merged")
    add("changes", doc, { since: "merged", count: 1, as: "from-" + doc })
    crossed.merge(local)
  }
  add("apply", "b", { data: "from-a" })
  add("apply", "a", { data: "from-b" })
  check("b", "crossed", crossed, 2, writers + 3)
  add("check", "a", { as: "converged", same: "crossed" })

  // Each replica can now read the other's resolution in isolation.
  revisit("a", "partial-b")
  revisit("b", "partial-a")
  const title = scalar(7)
  add("edit", "b", { do: [["put", ["title"], title], ["del", ["status"]]] })
  add("check", "b", { as: "resolved", expect: { state: { title }, conflictValues: {}, headCount: 1, changeCount: writers + 4 } })
  add("changes", "b", { since: "crossed", count: 1, as: "resolution" })
  add("apply", "a", { data: "resolution" })
  add("check", "a", { as: "returned", same: "resolved" })
  revisit("a", "crossed")
  revisit("b", "crossed")
  const status = scalar(8)
  add("edit", "a", { do: [["put", ["status"], status]] })
  add("check", "a", { as: "rewritten", expect: { state: { title, status }, conflictValues: {}, headCount: 1, changeCount: writers + 5 } })
  if (history) {
    add("save", "a", { as: "final" })
    add("load", "c", { side: "reader", actor: "ff", data: "final" })
    revisit("c", "merged", "partial-a", "partial-b", "crossed", "resolved")
    add("check", "c", { as: "reloaded", same: "rewritten" })
  }
  return { category: "interop", steps }
}
