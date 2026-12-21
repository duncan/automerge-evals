import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { root, read, validate } from "./schema.js"
import { checkHistory, compare, execute } from "./evaluate.js"

const digest = (data) => createHash("sha256").update(data).digest("hex")
const path = (id) => root + "fixtures/" + id + ".json"

export function generateFixture(reference, file) {
  return async (s, writer, reader, result) => {
    await execute(s, writer, reader, result)
    const doc = s.fixture
    const observation = await writer.send({ op: "inspect", doc })
    checkHistory(observation)
    const payload = {
      document: await writer.send({ op: "save", doc }),
      changes: await writer.send({ op: "changes", doc, since: [] }),
    }
    const fixture = {
      format: 1,
      id: s.id,
      reference,
      sourceHash: digest(readFileSync(file)),
      payloadHash: digest(JSON.stringify(payload)),
      payload,
      observation,
    }
    writeFileSync(path(s.id), JSON.stringify(fixture, null, 2) + "\n")
  }
}

export function readFixture(id) {
  const f = read(path(id))
  compare([1, id], [f.format, f.id], "fixture")
  validate("observation", f.observation)
  checkHistory(f.observation)
  compare(f.payloadHash, digest(JSON.stringify(f.payload)), "payload digest")
  return f
}

export function verifyFixture(reference, file) {
  return async (s, writer, reader, result) => {
    const f = readFixture(s.id)
    compare(reference, f.reference, "provenance")
    compare(digest(readFileSync(file)), f.sourceHash, "scenario digest")
    await execute(s, writer, reader, result)
    compare(f.observation, await writer.send({ op: "inspect", doc: s.fixture }), "pinned writer")
    await writer.send({ op: "reset" })
    await evaluateFixture(s, writer, reader, result)
  }
}
export async function evaluateFixture(s, writer, reader, result) {
  const { payload, observation } = readFixture(s.id)
  for (const doc of ["document", "changes"]) {
    result.operation = { op: "import", doc }
    const actor = "eeee"
    if (doc === "document") await reader.send({ op: "load", doc, actor, data: payload.document })
    else {
      await reader.send({ op: "create", doc, actor })
      await reader.send({ op: "apply", doc, data: payload.changes })
    }
    const actual = await reader.send({ op: "inspect", doc })
    result.observations[doc] = actual
    compare(observation, actual, doc)
  }
}
