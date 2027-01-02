import { branchRoute } from "./branch-route.js"
import { storedChange } from "./change-input.js"
import { canonicalChangeBatch } from "./compressed-change-witness.js"
import { compare } from "./evaluate.js"
import { checkObservation, registerSuite } from "./registers.js"
import { textCut, textEdit } from "./text-model.js"
import { textVectors } from "./text-vectors.js"

function profile(caps) {
  if (["core@1", "text@1", "changes@1", "conflicts@1"].every(c => caps.includes(c))) return "core"
  if (caps.includes("root-text-splices@1")) return "text-splices"
}

// Retain the original wire bytes for transfer. Earlier branch checkpoints
// intentionally compare raw bytes; the text suites opt into normalization.
export function canonicalTextBatch(bytes) {
  try {
    const plain = canonicalChangeBatch(bytes)
    if (bytes.reduce((n, hex) => n + hex.length, 0) > 32768) {
      throw Object.assign(Error("text export exceeds evidence budget"), { status: "failed" })
    }
    return plain
  } catch (error) {
    if (["invalid", "unsupported"].includes(error.kind)) error.status = "failed"
    throw error
  }
}

// Rich-text fields are not required here, but a peer that reports them must
// describe the same unmarked text. No span at all for an empty object.
export function inspectText(expected, actual) {
  if (!Object.hasOwn(actual, "spans")) return checkObservation(expected, actual)
  const { spans, ...rest } = actual
  checkObservation(expected, rest)
  const { objects, state } = expected.observation
  const [path] = Object.keys(objects)
  const [{ text }] = Object.values(state)
  compare(text ? { [path]: [{ text }] } : {}, spans, "$/spans")
}

export const textModel = { profile, canonical: canonicalTextBatch, inspect: inspectText, project: textCut, editModel: textEdit }

export function spliceVectors(seed) {
  return textVectors(seed).map(v => {
    let base = textEdit([], "aa", ["put", [v.key], { text: v.initial }])
    for (const edit of v.prefix) base = textEdit(base, "aa", edit)
    const input = base.map(({ bytes }) => bytes)
    // Exercise actual compressed input even with raw-only reference exports.
    if (input[0].length > 512) input[0] = storedChange(input[0])
    const plain = canonicalTextBatch(input)
    if (base.some((tx, i) => tx.bytes !== plain[i])) throw Error("text input drift")
    return { ...v, base, input }
  })
}

export function spliceRoute(peers, v, variant, writer, reader, session) {
  return spliceBranch(textModel, peers, v, writer, reader, session)
}

// The exchange schedule is identical with or without formatting. The two
// models independently decide the anchor and which display fields to check.
export function spliceBranch(model, peers, v, writer, reader, session) {
  const actor = v.leftActor ?? "bb"
  return branchRoute(model, peers, v, writer, reader, session, async open => {
    await open(writer, actor, async a => {
      const left = await a.author("left", v.left)
      await open(reader, v.rightActor ?? "bc", async b => {
        const right = await b.author("right", v.right)
        await a.receive("joined", right)
        const next = await a.author("next", [v.next])
        const late = await b.author("late", [v.late])
        await b.receive("joined", { suffix: [...left.suffix, ...next.suffix], bytes: [...left.bytes, ...next.bytes] })
        await a.receive("late", late)
        const last = await b.author("last", [v.last])
        await a.receive("last", last)
        // Reopen B's verified full export on A's side and resume A's actor.
        // A never writes a competing change with that sequence number.
        await open(writer, actor, async c => {
          const fresh = await c.author("fresh", [v.fresh])
          await a.receive("return", fresh)
          await b.receive("return", fresh)
        }, b.handover())
      })
    })
  })
}

export function textSplices(name, adapter, seed) {
  return registerSuite({ suite: "text-splices", vectors: spliceVectors, profile, route: spliceRoute,
    variants: ["fork"] }, name, adapter, seed)
}
