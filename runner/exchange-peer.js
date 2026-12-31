import { spawn } from "node:child_process"
import { boundFields, parseReply } from "./read-process.js"
import { root, validate } from "./schema.js"

const operations = new Set(["reset", "create", "apply", "load", "edit", "inspect", "save", "changes"])

// Only fixed runner text belongs in errors, never the adapter's diagnostics,
// malformed JSON, unexpected version, or schema errors containing wire paths.
function failure(op, reason, status = "failed") {
  return Object.assign(Error(`${op}: ${reason}`), { op, status })
}

function receive(op, bytes) {
  let reply
  try {
    const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    reply = parseReply(line)
    boundFields(reply)
    // Bound the schema's uniqueItems checks before validating any observation.
    if (reply?.ok?.heads?.length > 64) throw Error()
    for (const deps of Object.values(reply?.ok?.graph ?? {})) if (deps?.length > 64) throw Error()
    validate("reply", reply)
    if ("ok" in reply) {
      const { ok } = reply
      if (op === "hello") validate("hello", ok)
      else if (op === "inspect") validate("observation", ok)
      else if (op === "save") validate("hex", ok)
      else if (op === "changes") {
        if (!Array.isArray(ok)) throw Error()
        for (const change of ok) validate("hex", change)
      } else if (ok !== null) throw Error()
      return ok
    }
  } catch {
    throw failure(op, "invalid reply")
  }
  throw failure(op, "request rejected")
}

// One child per exchange. A peer error rejects both the outstanding call and
// the session with .op and .status; the callback's own assertions pass through.
// Even a successful callback is provisional until EOF and clean process exit.
export async function withExchangePeer(adapter, callback, { timeout = 15 } = {}) {
  let child
  try {
    const [exe, ...args] = adapter.command
    child = spawn(exe, args, { cwd: root, stdio: ["pipe", "pipe", "ignore"] })
  } catch {
    throw failure("spawn", "cannot start adapter", "infrastructure-error")
  }
  return new Promise((resolve, reject) => {
    let phase = "spawn"
    let done = false
    let pending, timer, result

    function fail(error) {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdin.destroy()
      child.stdout.destroy()
      child.kill("SIGKILL")
      pending?.reject(error)
      reject(error)
    }
    function deadline(op) {
      phase = op
      timer = setTimeout(() => fail(failure(op, "timed out")), timeout * 1000)
    }
    function send(request) {
      return new Promise((resolve, reject) => {
        pending = { resolve, reject, chunks: [], size: 0 }
        deadline(request.op)
        child.stdin.write(JSON.stringify(request) + "\n")
      })
    }
    async function requestReply(request) {
      if (done || phase !== "idle") throw failure(phase, "expected an idle peer")
      if (!operations.has(request?.op) || request.patches) throw failure(phase, "unsupported request")
      try {
        boundFields(request)
        validate("request", request)
      } catch {
        throw failure(request.op, "invalid request")
      }
      return send(request)
    }
    function call(request) {
      const reply = requestReply(request)
      // An exception in the callback can leave this promise unawaited.
      reply.catch(fail)
      return reply
    }
    async function run() {
      const hello = await send({ op: "hello" })
      if (hello.version !== adapter.version) throw failure("hello", "version mismatch", "infrastructure-error")
      result = await callback({ capabilities: hello.capabilities, call })
      if (done) return
      if (pending) throw failure(phase, "callback returned with an outstanding request")
      deadline("shutdown")
      child.stdin.end()
    }

    child.once("spawn", () => run().catch(fail))
    child.on("error", () => fail(failure(phase, "adapter process error", child.pid ? "failed" : "infrastructure-error")))
    child.stdin.on("error", () => fail(failure(phase, "stdin error")))
    child.stdout.on("error", () => fail(failure(phase, "stdout error")))
    child.stdout.on("data", (data) => {
      if (done) return
      if (!pending) return fail(failure(phase, "unexpected stdout"))
      const limit = phase === "hello" || phase === "reset" ? 65536 : 4 * 1024 * 1024
      pending.size += data.length
      if (pending.size > limit) return fail(failure(phase, "stdout exceeds byte limit"))
      pending.chunks.push(data)
      const lf = data.indexOf(10)
      if (lf === -1) return
      if (lf !== data.length - 1) return fail(failure(phase, "extra stdout after reply"))
      try {
        const ok = receive(phase, Buffer.concat(pending.chunks, pending.size))
        clearTimeout(timer)
        phase = "idle"
        pending.resolve(ok)
        pending = null
      } catch (error) {
        fail(error)
      }
    })
    child.stdout.on("end", () => {
      if (phase !== "shutdown") fail(failure(phase, "unexpected EOF"))
    })
    child.once("close", (code) => {
      if (done) return
      if (code !== 0) return fail(failure(phase, "adapter exited unsuccessfully"))
      if (phase !== "shutdown" || !child.stdout.readableEnded || !child.stdin.writableFinished)
        return fail(failure(phase, "incomplete exchange"))
      done = true
      clearTimeout(timer)
      resolve(result)
    })
  })
}
