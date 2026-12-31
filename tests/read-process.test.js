import assert from "node:assert/strict"
import { test } from "node:test"
import { readProcess } from "../runner/read-process.js"

const capabilities = ["read-root-bool@1", "trace-root-bool@1"]
const hello = { protocol: 2, version: "test", capabilities }
const document = { op: "readDocument", data: "00", trace: false }
const batch = { op: "readBatch", data: [], trace: true }
const observation = { state: { "a\u2028b\u2029💡": { null: null } }, objects: {}, conflicts: {}, heads: [], graph: {}, actors: {} }
const plain = { ok: { observation } }
const traced = { ok: { observation, trace: {} } }
const answer = (reply) => `send(${JSON.stringify(reply)})`

// Check exactly what was disclosed, in order, including that probes don't reset.
function stub(request, read, { opening = answer({ ok: hello }), reset = answer({ ok: null }), end = "" } = {}) {
  const calls = [{ op: "hello" }]
  if (request) calls.push({ op: "reset" }, request)
  const source = `
    const assert = require("node:assert/strict")
    const calls = ${JSON.stringify(calls)}
    const out = data => process.stdout.write(data)
    const send = value => out(JSON.stringify(value) + "\\n")
    require("node:readline").createInterface({input: process.stdin})
      .on("line", line => {
        const call = JSON.parse(line)
        assert.deepEqual(call, calls.shift())
        switch (call.op) {
          case "hello": ${opening}; break
          case "reset": ${reset}; break
          default: ${read}
        }
      }).on("close", () => { assert.equal(calls.length, 0); ${end} })
  `
  return { command: [process.execPath, "--input-type=commonjs", "-e", source], version: hello.version }
}

const failed = { status: "failed" }
const infrastructure = { status: "infrastructure-error" }

test("probe needs no capability; scheduled reads require the exact mode on fresh hello", async () => {
  const partial = { ...hello, capabilities: [] }
  const opening = answer({ ok: partial })
  assert.deepEqual(await readProcess(stub(null, "", { opening })), { hello: partial })
  await assert.rejects(readProcess(stub(document, "", { opening }), document), failed)
  for (const capability of capabilities) {
    const one = { ...hello, capabilities: [capability] }
    const options = { opening: answer({ ok: one }) }
    await assert.rejects(readProcess(stub(batch, "", options), batch), failed)
    if (capability === capabilities[0])
      assert.deepEqual(await readProcess(stub(document, answer(plain), options), document), { hello: one, reply: plain })
  }
})

test("both routes and modes preserve the complete reply and split only at LF", async () => {
  for (const route of [document, batch]) {
    for (const trace of [false, true]) {
      const request = { ...route, trace }
      const reply = trace ? traced : plain
      const read = `
        const buf = Buffer.from(${JSON.stringify(JSON.stringify(reply) + "\n")})
        const split = buf.indexOf(0xf0) + 1
        out(buf.subarray(0, split))
        setTimeout(() => out(buf.subarray(split)), 10)`
      assert.deepEqual(await readProcess(stub(request, read), request), { hello, reply })
    }
  }
})

test("read rejections are data, not legacy errors or process failures", async () => {
  for (const kind of ["invalid", "unsupported"]) {
    const reply = { kind, error: "no" }
    assert.deepEqual(await readProcess(stub(batch, answer(reply)), batch), { hello, reply })
  }
  for (const reply of [{ error: "no" }, { kind: "other", error: "no" }, plain, { ok: null }])
    await assert.rejects(readProcess(stub(batch, answer(reply)), batch), failed)
  await assert.rejects(readProcess(stub(document, answer(traced)), document), failed)
})

test("missing executable and manifest mismatch block scoring; bad hello and reset fail", async () => {
  await assert.rejects(readProcess({ command: ["./no-such-reader"] }), infrastructure)
  await assert.rejects(readProcess({ ...stub(null, ""), version: "other" }), infrastructure)
  for (const opening of [answer({ ok: { ...hello, protocol: 1 } }), answer({ error: "no" }), 'out("log\\n")'])
    await assert.rejects(readProcess(stub(null, "", { opening })), failed)
  for (const reset of [answer({ error: "no" }), answer({ ok: "00" })])
    await assert.rejects(readProcess(stub(batch, answer(traced), { reset }), batch), failed)
})

test("invalid UTF-8, extra output, missing LF and premature EOF fail", async () => {
  for (const read of [
    `out('{"kind":"invalid","error":"'); out(Buffer.from([255])); out('"}\\n')`,
    `${answer(traced)}; out("\\n")`,
    `process.stdout.end(JSON.stringify(${JSON.stringify(traced)}))`,
    "process.exit(0)",
    "process.kill(process.pid, 'SIGKILL')",
  ]) await assert.rejects(readProcess(stub(batch, read), batch), failed)
})

test("check stdout bounds even before LF and before validating hex", async () => {
  const oversized = `out("a".repeat(5 * 1024 * 1024))`
  await assert.rejects(readProcess(stub(batch, oversized), batch), { ...failed, message: /byte limit/ })
  const read = `const reply = ${JSON.stringify(traced)}
    reply.ok.observation.actors["0".repeat(64)] = "aa".repeat(1024 * 1024 + 1)
    send(reply)`
  await assert.rejects(readProcess(stub(batch, read), batch), { ...failed, message: /oversized/ })
})

test("require clean shutdown even after a valid reply or probe", async () => {
  for (const end of ['out("trailing")', 'out("\\n")', "process.exitCode = 3"]) {
    await assert.rejects(readProcess(stub(null, "", { end })), failed)
    await assert.rejects(readProcess(stub(batch, answer(traced), { end }), batch), failed)
  }
})

test("bound both stalled replies and shutdown", async () => {
  const hang = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'
  for (const adapter of [stub(batch, hang), stub(batch, answer(traced), { end: hang })])
    await assert.rejects(readProcess(adapter, batch, { timeout: 0.4 }), { ...failed, message: /timed out/ })
})

test("duplicate member names cannot hide conflicting success fields or refusals", async () => {
  const raw = line => `out(${JSON.stringify(line + "\n")})`
  for (const line of [
    JSON.stringify(plain).replace('"state":', '"state":{"wrong":{"bool":true}},"st\\u0061te" :'),
    '{"error":"bad", "kind":"unsupported", "kind":"invalid"}',
    '{"error":"bad", "kind":"unsupported", "k\\u0069nd" : "invalid"}',
  ]) await assert.rejects(readProcess(stub(document, raw(line)), document), { ...failed, message: /duplicate JSON member/ })
  const state = { '"}:"{': { bool: false }, "é": { bool: true }, "e\u0301": { null: null } }
  const reply = { ok: { observation: { ...observation, state } } }
  assert.deepEqual((await readProcess(stub(document, answer(reply)), document)).reply, reply)
})
