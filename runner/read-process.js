import { spawn } from "node:child_process"
import { validateReadExchange } from "./read-wire.js"
import { root, validate } from "./schema.js"

// Allow a full MiB in hex plus the observation and trace, but don't run the
// schema's repeated byte patterns on arbitrarily large strings, even nested.
const MiB = 1024 * 1024
export function boundFields(value, depth = 0) {
  if (typeof value === "string" && value.length > 2 * MiB) throw Error("oversized wire string")
  if (!value || typeof value !== "object") return
  if (depth > 32) throw Error("excessive wire nesting")
  for (const key of Object.keys(value)) {
    if (key.length > 2 * MiB) throw Error("oversized wire key")
    boundFields(value[key], depth + 1)
  }
}

// JSON.parse validates syntax but silently keeps the last duplicate member. Walk
// only the object boundaries and quoted tokens of that same, already valid JSON.
// Decode names before comparing, without Unicode normalization.
export function parseReply(line) {
  const reply = JSON.parse(line)
  const scopes = []
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "{") {
      if (scopes.length >= 32) throw Error("excessive wire nesting")
      scopes.push(new Set())
    } else if (line[i] === "}") scopes.pop()
    else if (line[i] === '"') {
      const start = i
      while (line[++i] !== '"') if (line[i] === "\\") i++
      let next = i + 1
      while (next < line.length && " \t\r\n".includes(line[next])) next++
      if (line[next] !== ":") continue
      const name = JSON.parse(line.slice(start, i + 1))
      const keys = scopes.at(-1)
      if (keys.has(name)) throw Error("duplicate JSON member")
      keys.add(name)
    }
  }
  return reply
}

// One isolated probe or scheduled read. Don't commit even a well-formed
// rejection until stdout reaches EOF and the process exits successfully.
export async function readProcess(adapter, request = null, { timeout = 15 } = {}) {
  let child
  try {
    if (request !== null) {
      boundFields(request)
      validate("readRequest", request)
    }
    const [exe, ...args] = adapter.command
    child = spawn(exe, args, { cwd: root, stdio: ["pipe", "pipe", "inherit"] })
  } catch (error) {
    throw Object.assign(error, { status: "infrastructure-error" })
  }

  return new Promise((resolve, reject) => {
    const result = {}
    let phase, timer
    let done = false
    let size = 0
    const chunks = []

    function fail(error, status = "failed") {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdin.destroy()
      child.stdout.destroy()
      child.kill("SIGKILL")
      reject(Object.assign(error, { status }))
    }
    function send(call) {
      phase = call?.op ?? "shutdown"
      clearTimeout(timer)
      timer = setTimeout(() => fail(Error(phase + " timed out")), timeout * 1000)
      if (call) child.stdin.write(JSON.stringify(call) + "\n")
      else child.stdin.end()
    }
    function receive(reply) {
      boundFields(reply)
      if (phase === "hello" || phase === "reset") {
        validate("reply", reply)
        if ("error" in reply) throw Error(phase + " rejected: " + reply.error)
        if (phase === "reset") {
          if (reply.ok !== null) throw Error("expected null for reset")
          return send(request)
        }
        validate("hello", reply.ok)
        const hello = reply.ok
        result.hello = hello
        if (hello.version !== adapter.version)
          return fail(Error(`expected version ${adapter.version}, got ${hello.version}`), "infrastructure-error")
        if (request === null) return send(null)
        const required = ["read-root-bool@1"]
        if (request.trace) required.push("trace-root-bool@1")
        for (const capability of required)
          if (!hello.capabilities.includes(capability)) throw Error("missing capability " + capability)
        return send({ op: "reset" })
      }
      // Bound uniqueness checks before schema validation. No legal reply in
      // this profile has more heads or direct parents than changes.
      if (reply?.ok?.observation?.heads?.length > 64) throw Error("too many heads")
      for (const deps of Object.values(reply?.ok?.observation?.graph ?? {}))
        if (deps?.length > 64) throw Error("too many dependencies")
      for (const change of Object.values(reply?.ok?.trace ?? {}))
        if (change?.deps?.length > 64) throw Error("too many trace dependencies")
      validateReadExchange(request, reply)
      result.reply = reply
      send(null)
    }

    child.on("error", (error) => fail(error, child.pid ? "failed" : "infrastructure-error"))
    child.stdin.on("error", (error) => fail(error))
    child.stdout.on("error", (error) => fail(error))
    child.once("spawn", () => send({ op: "hello" }))
    child.stdout.on("data", (data) => {
      if (done) return
      try {
        if (phase === "shutdown") throw Error("unexpected stdout after final reply")
        const limit = phase === "hello" || phase === "reset" ? 65536 : 4 * MiB
        size += data.length
        if (size > limit) throw Error(phase + " stdout exceeds byte limit")
        chunks.push(data)
        const lf = data.indexOf(10)
        if (lf === -1) return
        if (lf !== data.length - 1) throw Error("unexpected stdout after " + phase)
        const bytes = Buffer.concat(chunks, size)
        chunks.length = size = 0
        const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
        receive(parseReply(line))
      } catch (error) {
        fail(error)
      }
    })
    child.stdout.on("end", () => {
      if (phase !== "shutdown") fail(Error("unexpected EOF during " + phase))
    })
    child.on("close", (code, signal) => {
      if (done) return
      if (code !== 0) return fail(Error("adapter exited " + (signal || code)))
      if (phase !== "shutdown" || !child.stdout.readableEnded || !child.stdin.writableFinished)
        return fail(Error("unexpected EOF during " + phase))
      done = true
      clearTimeout(timer)
      resolve(result)
    })
  })
}
