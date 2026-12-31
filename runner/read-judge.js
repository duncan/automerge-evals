import { compare, Difference } from "./evaluate.js"
import { reconstructBatch, reconstructDocument } from "./read-reconstruction.js"
import { validateReadExchange } from "./read-wire.js"
import { validate } from "./schema.js"

function request({ route, data }, trace) {
  if (route === "document") return { op: "readDocument", data, trace }
  if (route === "batch") return { op: "readBatch", data, trace }
  throw Error(`unknown read route: ${route}`)
}

// Run before scheduling any candidate. A disagreement here is an evaluator fault,
// including when the decoder refuses for a different reason than the control.
export function verifyReadVector(vector) {
  const req = request(vector, true)
  validate("readRequest", req)
  const reconstruct = vector.route === "document" ? reconstructDocument : reconstructBatch
  let result
  try {
    result = reconstruct(req.data)
  } catch (error) {
    if (error?.kind !== "invalid" && error?.kind !== "unsupported") throw error
    if (vector.expected !== error.kind) {
      throw Error(`expected ${vector.expected}, decoder returned ${error.kind}: ${error.message}`, { cause: error })
    }
    return
  }
  if (vector.expected !== "valid") throw Error(`expected ${vector.expected}, decoder accepted input`)
  const { observation, trace } = vector
  compare({ observation, trace }, result)
  validateReadExchange(req, { ok: result })
}

// Only for preflighted vectors and negotiated modes. Unlike scenario observations,
// the entire raw reply matters, including hash names, array order and optional fields.
export function judgeReadReply(vector, trace, reply) {
  const req = request(vector, trace)
  try {
    validateReadExchange(req, reply)
  } catch (error) {
    return { status: "failed", error: error.message }
  }
  const actual = Object.hasOwn(reply, "ok") ? "valid" : reply.kind
  if (actual !== vector.expected) {
    return { status: "failed", path: "$/kind", expected: vector.expected, actual,
      ...(actual === "valid" ? {} : { error: reply.error }) }
  }
  if (actual !== "valid") return { status: "control-confirmed" }

  const ok = { observation: vector.observation }
  if (trace) ok.trace = vector.trace
  try {
    compare({ ok }, reply)
    return { status: "passed" }
  } catch (error) {
    if (!(error instanceof Difference)) throw error
    const { path, expected, actual } = error
    return { status: "failed", path, expected, actual }
  }
}
