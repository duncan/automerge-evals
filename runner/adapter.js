import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { root, validate } from "./schema.js"

export class Rejection extends Error {}
const REPLIES = {
  hello: "hello",
  inspect: "observation",
  save: "hex",
  cursor: "cursor",
  position: "position",
  elements: "operationIds",
}
export class Adapter {
  constructor({ command, version, family }) {
    this.command = command
    this.version = version
    this.family = family
    this.start()
  }
  start() {
    const [exe, ...args] = this.command
    const child = spawn(exe, args, { cwd: root, stdio: ["pipe", "pipe", "inherit"] })
    this.child = child
    this.dead = null
    this.info = null
    // A replaced process can still report its exit. Only the current one may stop the adapter.
    const stop = (e) => this.child === child && this.stop(e)
    child.on("error", stop)
    child.stdin.on("error", stop)
    child.on("exit", (code, signal) => stop(Error("adapter exited " + (signal || code))))
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child !== child || this.dead) return
      const call = this.pending
      if (!call) return stop(Error("unexpected stdout"))
      try {
        const reply = JSON.parse(line)
        validate("reply", reply)
        if ("error" in reply) call.reject(new Rejection(reply.error))
        else {
          const type = REPLIES[call.op]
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
    const timer = setTimeout(() => this.stop(Error(request.op + " timed out")), 15000)
    try {
      return await new Promise((resolve, reject) => {
        this.pending = { op: request.op, resolve, reject }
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
