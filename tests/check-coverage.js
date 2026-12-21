// Treat a lost capability as a CI regression, even if the remaining cases pass.
import assert from "node:assert/strict"
import {read} from "../runner/schema.js"
for (const file of process.argv.slice(2)) {
  const {results, summary} = read(file)
  console.log(file, summary)
  assert.ok(summary.passed > 0)
  for (const result of results) {
    if (result.status === "passed") continue
    const known = result.adapters.join() === "javascript" &&
      ["wide-numbers", "list-text-id"].includes(result.id)
    assert.ok(known && result.status === "unsupported", JSON.stringify(result))
  }
}
