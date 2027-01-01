import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { registerHistories } from "../runner/register-histories.js"

test("older bounded schedules and partial core cannot opt in implicitly", async () => {
  for (const capabilities of [["register-root-bool@1", "register-document-root-bool@1", "register-repeat-put@1"],
    ["core@1", "binary@1", "changes@1"]]) {
    const hello = JSON.stringify({ ok: { protocol: 2, version: "1", capabilities } })
    const command = [process.execPath, "-e", `process.stdin.once('data',()=>console.log(${JSON.stringify(hello)}));process.stdin.resume()`]
    const r = await registerHistories("control", { version: "1", command }, 2147483646, 2)
    assert.equal(r.status, "unsupported")
    assert.deepEqual(r.results, [])
    assert.deepEqual(r.evidence.vectors.map(v => v.seed), [2147483646, 2147483647])
  }
})

test("CLI restricts seed ranges and accepts counts only for the generated checkpoint", () => {
  for (const [cmd, ...args] of [["repeat-put", "--count", "2"], ["register-histories", "--count", "2", "--seed", "2147483647"],
    ...["0", "01", "101", "1e1"].map(n => ["register-histories", "--count", n])]) {
    const r = spawnSync(process.execPath, ["runner/cli.js", cmd, "--adapter", "rust", ...args], { encoding: "utf8" })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /count|histories/)
  }
})
