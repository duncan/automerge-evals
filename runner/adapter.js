import { spawn } from "node:child_process"
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { StringDecoder } from "node:string_decoder"
import { root, validate } from "./schema.js"

export class Rejection extends Error {}
// Call back with each line. Node's readline also ends lines at U+2028 and U+2029, which JSON allows in a string.
export function eachLine(stream, callback) {
  const decoder = new StringDecoder("utf8")
  let rest = ""
  stream.on("data", (data) => {
    const lines = (rest + decoder.write(data)).split("\n")
    rest = lines.pop()
    lines.forEach(callback)
  })
}

// The adapter's process died or stopped answering. The signature tells one crash from another.
export class Crash extends Error {
  constructor(message, signature) {
    super(message)
    this.signature = signature
  }
}

// Find what a crashing process said: a Rust panic, a Swift fatal error or an uncaught exception.
// Numbers in the message, such as a length, depend on the schedule. The source position does not.
export function describeCrash(exit, op, stderr) {
  const rust = [...stderr.matchAll(/panicked at (.+):\n(.*)/g)].at(-1)
  const [, where, what] =
    rust ?? /^(.*?): (Fatal error.*)$/m.exec(stderr) ?? /^()((?:Uncaught )?\w*(?:Error|Exception)\b.*)$/m.exec(stderr) ?? []
  if (!what) return new Crash("adapter exited " + exit, "exit " + exit + " during " + op)
  const detail = where ? what + " at " + where : what
  return new Crash("adapter exited " + exit + ": " + detail, "exit " + exit + ": " + what.replaceAll(/\d+/g, "#") + (where && " at " + where))
}
const REPLIES = {
  hello: "hello",
  inspect: "observation",
  save: "hex",
  cursor: "cursor",
  position: "position",
  elements: "operationIds",
  send: "message",
  saveSync: "hex",
  saveIncremental: "message",
  diff: "patches",
}
// A process's stderr, in a file rather than a pipe. A pipe can deliver what was written before a
// reply after that reply. A file already holds it, so each message belongs to the right request.
class Diagnostics {
  constructor() {
    const dir = mkdtempSync(tmpdir() + "/automerge-evals-")
    this.fd = openSync(dir + "/stderr", "a+")
    rmSync(dir, { recursive: true })
    this.end = 0
  }
  // Pass on what was written since the last call, and return it.
  take() {
    const added = Buffer.alloc(fstatSync(this.fd).size - this.end)
    this.end += readSync(this.fd, added, 0, added.length, this.end)
    if (added.length) process.stderr.write(added)
    return added.toString()
  }
  close() {
    closeSync(this.fd)
  }
}

export class Adapter {
  constructor({ command, version, family }, { timeout = 15 } = {}) {
    this.command = command
    this.version = version
    this.family = family
    this.timeout = timeout
    this.start()
  }
  start() {
    const [exe, ...args] = this.command
    const diagnostics = new Diagnostics()
    const child = spawn(exe, args, { cwd: root, stdio: ["pipe", "pipe", diagnostics.fd] })
    this.diagnostics = diagnostics
    this.child = child
    this.dead = null
    this.info = null
    // A replaced process can still report its exit. Only the current one may stop the adapter.
    const stop = (e) => this.child === child && this.stop(e)
    child.on("error", stop)
    // Writing to a dead process fails before its last words arrive, so let close report it.
    child.stdin.on("error", () => {})
    child.on("close", (code, signal) => {
      const said = diagnostics.take()
      diagnostics.close()
      stop(describeCrash(signal || code, this.pending?.op ?? "no request", said))
    })
    eachLine(child.stdout, (line) => {
      if (this.child !== child || this.dead) return
      const call = this.pending
      if (!call) return stop(Error("unexpected stdout"))
      try {
        const reply = JSON.parse(line)
        validate("reply", reply)
        if ("error" in reply) call.reject(new Rejection(reply.error))
        else {
          const type = call.patches ? "patches" : REPLIES[call.op]
          if (type) validate(type, reply.ok)
          else if (call.op === "changes" ? !Array.isArray(reply.ok) : reply.ok !== null)
            throw Error("wrong response type for " + call.op)
          call.resolve(reply.ok)
        }
        this.pending = null
      } catch (e) {
        stop(e)
      }
    })
  }
  stop(error) {
    this.closed ||= !error
    this.dead ||= error || Error("closed")
    this.pending?.reject(this.dead)
    this.pending = null
    this.child.kill()
  }
  async send(request) {
    if (this.dead) throw this.dead
    validate("request", request)
    if (this.pending) throw Error("requests must be serial")
    const timer = setTimeout(() => {
      const message = request.op + " timed out"
      this.stop(new Crash(message, message))
    }, this.timeout * 1000)
    try {
      return await new Promise((resolve, reject) => {
        // What earlier requests said does not explain a crash in this one.
        this.diagnostics.take()
        this.pending = { op: request.op, patches: request.patches, resolve, reject }
        this.child.stdin.write(JSON.stringify(request) + "\n")
      })
    } finally {
      clearTimeout(timer)
    }
  }
  // Each scenario begins here. A crash or timeout ends only the scenario that caused it, so
  // replace a process that died after answering hello. One that never answered stays dead.
  async hello() {
    if (this.dead && this.ready && !this.closed) this.start()
    this.info ||= await this.send({ op: "hello" })
    if (this.info.version !== this.version)
      throw Error("expected version " + this.version + ", got " + this.info.version)
    this.ready = true
    return this.info
  }
}
