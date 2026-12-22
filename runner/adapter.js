import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { root, validate } from "./schema.js"

export class Rejection extends Error {}
export class Adapter {
  constructor({ command: [exe, ...args], version, family }) {
    this.version = version
    this.family = family
    this.child = spawn(exe, args, { cwd: root, stdio: ["pipe", "pipe", "inherit"] })
    this.child.on("error", (e) => this.stop(e))
    this.child.stdin.on("error", (e) => this.stop(e))
    this.child.on("exit", (code, signal) => this.stop(Error("adapter exited " + (signal || code))))
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const call = this.pending
      if (!call) return this.stop(Error("unexpected stdout"))
      try {
        const reply = JSON.parse(line)
        validate("reply", reply)
        if ("error" in reply) call.reject(new Rejection(reply.error))
        else {
          const type = { hello: "hello", inspect: "observation", save: "hex" }[call.op]
          if (type) validate(type, reply.ok)
          else if (call.op === "changes" ? !Array.isArray(reply.ok) : reply.ok !== null)
            throw Error("wrong response type for " + call.op)
          call.resolve(reply.ok)
        }
        this.pending = null
      } catch (e) {
        this.stop(e)
      }
    })
  }
  stop(error = Error("closed")) {
    this.dead ||= error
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
  async hello() {
    this.info ||= await this.send({ op: "hello" })
    if (this.info.version !== this.version)
      throw Error("expected version " + this.version + ", got " + this.info.version)
    return this.info
  }
}
