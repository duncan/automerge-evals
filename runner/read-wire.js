import { validate } from "./schema.js"

// Opt-in wire checks only. History, profile limits and byte identity need independent evidence.
export function validateReadExchange(request, reply) {
  validate("readRequest", request)
  validate("readReply", reply)
  if (Object.hasOwn(reply, "ok") && Object.hasOwn(reply.ok, "trace") !== request.trace)
    throw Error("readReply invalid: trace presence must match request")
}
