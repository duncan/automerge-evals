// Characterize the raw failed commands separately from candidate scoring.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { listCounterDocumentVectors } from "../runner/list-counter-documents.js"

const vectors = listCounterDocumentVectors(42)
for (const adapter of ["rust", "javascript"]) {
  const js = adapter === "javascript"
  const run = spawnSync("./automerge-eval", ["list-counter-documents", "--adapter", adapter, "--seed", "42", "--json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 2 ** 21 })
  assert.equal(run.status, 1)
  const report = JSON.parse(run.stdout)
  assert.deepEqual([report.adapter, report.version, report.status], [adapter, js ? "3.6.0" : "0.13.0", "failed"])
  assert.equal(report.passed, js ? 108 : 128)
  assert.equal(report.scheduled, 136)
  assert.equal(report.results.length, report.scheduled)
  const rejected = ["next:edit", "edit: request rejected"]
  const wrongSlot = ["next:next:inspect", js ? "difference at $/conflicts/~1a~01~00~11" : "difference at $/state/a~1~0/list/1/bool"]
  const errors = { "counted-once": wrongSlot, "zero-once": wrongSlot }
  if (js) Object.assign(errors, {
    "hidden-counter": rejected, "emptied-slot": rejected,
    "partial-late": ["next:next:inspect", "difference at $/state/a~1~0/list/1/counter"],
    "typed-insert": ["next:next:delta", "difference at $/delta/0"],
  })
  let i = 0
  for (const { id } of vectors) for (const order of ["forward", "reverse"]) {
    for (const ref of ["rust", "javascript"]) for (const [writer, reader] of [["candidate", ref], [ref, "candidate"]]) {
      const x = report.results[i++]
      assert.deepEqual([x.id, x.order, x.writer, x.reader], [id, order, writer, reader])
      const error = writer === "candidate" ? errors[id] :
        js && id === "hidden-counter" ? ["fresh:edit", "edit: request rejected"] : undefined
      if (error) {
        assert.deepEqual([x.status, x.stage, x.error], ["failed", `candidate:${error[0]}`, error[1]])
        assert.equal(Object.keys(x.saves).length, writer === "candidate" ? 2 : 5)
      } else {
        assert.equal(x.status, "passed")
        assert.deepEqual(Object.keys(x.saves), ["prefix", "joined", "next", "continued", "last", "finished"])
      }
    }
  }
  assert.equal(i, report.scheduled)
  console.log(`${adapter} ${report.version}: ${report.status}, ${report.passed}/${report.scheduled} passed`)
}
