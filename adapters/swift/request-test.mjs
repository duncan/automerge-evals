// Run from the repository root after building the Swift and Rust adapters.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

function send(adapter, requests, encode) {
  const input = requests.map(request => encode(request)).join("\n") + "\n"
  const output = execFileSync(adapter, { input, encoding: "utf8" })
  const replies = output.trimEnd().split("\n").map(line => JSON.parse(line))
  assert.equal(replies.length, requests.length)
  return replies.map(reply => {
    assert.ok("ok" in reply, reply.error)
    return reply.ok
  })
}

const bom = "\ufeff"
const message = bom + "commit"
const items = [{ bool: true }, { bool: false }, { null: null }, { str: bom + 'e\u0301"\\' }]
const edit = {
  op: "edit", doc: "a", message,
  do: [
    ["put", ["key"], { str: "ordinary" }],
    ["put", [bom + "key"], { str: bom + "value" }],
    ["put", [bom], { str: bom }],
    ["put", ["items"], { list: [] }],
    ...items.map((item, i) => ["insert", ["items", i], item]),
  ],
}
for (const encode of [JSON.stringify, value => JSON.stringify(value).replaceAll(bom, "\\uFEFF")]) {
  const [, , data] = send("adapters/swift/.build/debug/automerge-eval-swift", [
    { op: "create", doc: "a", actor: "aa" }, edit, { op: "changes", doc: "a", since: [] },
  ], encode)
  // Swift 0.7.2's binding can itself lose U+FEFF on read. Check what Swift
  // actually wrote by reading its change through the Rust adapter.
  const [, , view] = send("adapters/rust/target/debug/automerge-eval-rust", [
    { op: "create", doc: "b", actor: "bb" }, { op: "apply", doc: "b", data }, { op: "inspect", doc: "b" },
  ], JSON.stringify)
  assert.deepEqual(view.state, {
    key: { str: "ordinary" }, [bom + "key"]: { str: bom + "value" },
    [bom]: { str: bom }, items: { list: items },
  })
  assert.deepEqual(Object.values(view.metadata), [{ time: "0", message }])
}
