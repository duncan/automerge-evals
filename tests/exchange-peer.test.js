import assert from "node:assert/strict"
import { test } from "node:test"
import { withExchangePeer } from "../runner/exchange-peer.js"

const hello = { protocol: 2, version: "test", capabilities: ["core@1"] }
const reset = { op: "reset" }
const inspect = { op: "inspect", doc: "a" }
const save = { op: "save", doc: "a" }
const changes = { op: "changes", doc: "a", since: [] }
const observation = {
  state: { ["__proto__"]: { bool: false }, "é": { bool: true }, "e\u0301": { null: null }, '"}:\u2028\u2029💡': { bool: true } },
  objects: {}, conflicts: {}, heads: [], graph: {}, actors: {}, metadata: {}, marks: {}, spans: {}, conflictValues: {},
}
const answer = (ok) => `out(${JSON.stringify(JSON.stringify({ ok }) + "\n")})`
const send = (request) => ({ call }) => call(request)
const failed = { status: "failed" }
const infrastructure = { status: "infrastructure-error" }

function stub(script, { opening = answer(hello), end = "" } = {}) {
  const source = `
    const out = data => process.stdout.write(data)
    let first = true
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line)
      if (first) {
        first = false
        if (line !== '{"op":"hello"}') process.exit(2)
        ${opening}
      } else {
        ${script}
      }
    }).on("close", () => { ${end} })
  `
  return { command: [process.execPath, "--input-type=commonjs", "-e", source], version: hello.version }
}

test("one handshake and serial requests preserve exact observation keys across split UTF-8", async () => {
  const requests = [
    reset, { op: "create", doc: "a", actor: "aa" }, { op: "apply", doc: "a", data: ["aa"] },
    { op: "edit", doc: "a", do: [["put", ["x"], { null: null }]] }, inspect, save, changes,
    { op: "load", doc: "b", actor: "bb", data: "ab" }, reset,
  ]
  const script = `
    require("node:assert/strict").deepEqual(request, queue.shift())
    if (request.op === "save") { ${answer("ab")} }
    else if (request.op === "changes") { ${answer(["aa", "bb"])} }
    else if (request.op === "inspect") {
      const bytes = Buffer.from(${JSON.stringify(JSON.stringify({ ok: observation }) + "\n")})
      const split = bytes.indexOf(0xf0) + 1
      out(bytes.subarray(0, split))
      setTimeout(() => out(bytes.subarray(split)), 10)
    } else { ${answer(null)} }`
  const adapter = stub(script, {
    opening: `global.queue = ${JSON.stringify(requests)}; ${answer(hello)}`,
    end: "if (queue.length) process.exitCode = 1",
  })
  const result = await withExchangePeer(adapter, async ({ capabilities, call }) => {
    assert.deepEqual(capabilities, hello.capabilities)
    const replies = []
    for (const request of requests) replies.push(await call(request))
    return replies
  })
  assert.deepEqual(result, [null, null, null, null, observation, "ab", ["aa", "bb"], null, null])
})

test("spawn and manifest errors are distinct from malformed or rejected hello", async () => {
  await assert.rejects(withExchangePeer({ command: ["./no-such-peer"] }, send(reset)), infrastructure)
  await assert.rejects(withExchangePeer({ ...stub(""), version: "other" }, send(reset)), infrastructure)
  for (const opening of [answer({ ...hello, protocol: 1 }), answer({ ...hello, capabilities: [1] }), 'out(\'{"error":"no"}\\n\')'])
    await assert.rejects(withExchangePeer(stub("", { opening }), send(reset)), { ...failed, op: "hello" })
})

test("validate success per operation, including every hex change", async () => {
  for (const [request, ok] of [[reset, "aa"], [inspect, {}], [save, "AA"], [changes, "00"], [changes, ["1@aa"]]])
    await assert.rejects(withExchangePeer(stub(answer(ok)), send(request)), { ...failed, op: request.op })
})

test("bad frames and adapter rejections abort without exposing diagnostic text", async () => {
  const duplicate = JSON.stringify({ ok: observation }).replace('"state":', '"state":{},"st\\u0061te":')
  for (const script of [
    `out(${JSON.stringify(duplicate + "\n")})`, 'out(\'{"error":"SECRET"}\\n\')', 'out("SECRET\\n")',
    answer({ ...observation, state: { SECRET: 42 } }),
    `const bytes = Buffer.from(${JSON.stringify(JSON.stringify({ ok: observation }) + "\n")});
     bytes[bytes.indexOf(0xf0)] = 255; out(bytes)`,
    // One small pipe write tests trailing bytes in the reply frame; a separate
    // write can instead arrive after stdin closes (covered below).
    `out(${JSON.stringify(JSON.stringify({ ok: observation }) + "\nextra")})`,
    'process.stdout.end("missing LF")', 'out("x".repeat(5 * 1024 * 1024))', "process.exit(0)",
  ]) {
    await assert.rejects(withExchangePeer(stub(script), send(inspect)), (error) => {
      assert.equal(error.status, "failed")
      assert.equal(error.op, "inspect")
      assert.doesNotMatch(error.stack, /SECRET/)
      return true
    })
  }
})

test("require clean shutdown, including after capability-only probe", async () => {
  await assert.rejects(withExchangePeer(stub(answer(observation), { end: 'out("extra")' }), send(inspect)),
    { ...failed, op: "shutdown", message: /unexpected stdout/ })
  for (const end of ['out("extra")', "process.exitCode = 3", "process.kill(process.pid, 'SIGKILL')"])
    await assert.rejects(withExchangePeer(stub("", { end }), () => true), { ...failed, op: "shutdown" })
})

test("deadlines cover requests and shutdown", async () => {
  const hang = "setInterval(() => {}, 1000)"
  for (const [adapter, op] of [[stub(hang), "reset"], [stub(answer(null), { end: hang }), "shutdown"]])
    await assert.rejects(withExchangePeer(adapter, send(reset), { timeout: 0.6 }), { ...failed, op, message: /timed out/ })
})

test("reject overlapping calls and pass callback errors through unchanged", async () => {
  await assert.rejects(withExchangePeer(stub(answer(null)), ({ call }) => Promise.all([call(reset), call(reset)])), /idle peer/)
  await assert.rejects(withExchangePeer(stub(""), ({ call }) => { call(reset) }), /outstanding request/)
  const mismatch = Error("comparison failed")
  await assert.rejects(withExchangePeer(stub(""), () => { throw mismatch }), (error) => error === mismatch)
})

test("a partial core or read-only adapter cannot enter the exchange", async () => {
  const { exchange } = await import("../runner/exchange.js")
  for (const capabilities of [["core@1", "binary@1"], ["changes@1", "binary@1"], ["read-root-bool@1"]]) {
    const adapter = stub("process.exit(3)", { opening: answer({ ...hello, capabilities }) })
    const report = await exchange("control", adapter, 42)
    assert.equal(report.status, "unsupported")
    assert.deepEqual(report.results, [])
  }
})

test("missing or incompatible pinned peers are infrastructure errors before scoring", async () => {
  const { probeReferences } = await import("../runner/exchange.js")
  const core = stub("", { opening: answer({ ...hello, capabilities: ["core@1", "changes@1", "binary@1"] }) })
  await probeReferences({ rust: core, javascript: core })
  for (const role of ["rust", "javascript"]) {
    for (const broken of [stub(""), stub("", { opening: "process.exit(1)" })]) {
      await assert.rejects(probeReferences({ rust: core, javascript: core, [role]: broken }),
        { ...infrastructure, message: new RegExp(`^${role} reference unavailable`) })
    }
  }
})
