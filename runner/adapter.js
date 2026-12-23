import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { root, validate } from "./schema.js"

export class Rejection extends Error {}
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
    const child = spawn(exe, args, { cwd: root, stdio: ["pipe", "pipe", "pipe"] })
    this.child = child
    this.dead = null
    this.info = null
    // A replaced process can still report its exit. Only the current one may stop the adapter.
    const stop = (e) => this.child === child && this.stop(e)
    child.on("error", stop)
    // Writing to a dead process fails before its last words arrive, so let close report it.
    child.stdin.on("error", () => {})
    this.stderr = ""
    child.stderr.setEncoding("utf8").on("data", (text) => {
      process.stderr.write(text)
      if (this.child === child) this.stderr = (this.stderr + text).slice(-65536)
    })
    child.on("close", (code, signal) => stop(describeCrash(signal || code, this.pending?.op ?? "no request", this.stderr)))
    createInterface({ input: child.stdout }).on("line", (line) => {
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
        this.stderr = ""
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
