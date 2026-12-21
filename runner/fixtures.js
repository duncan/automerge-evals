import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { root, read, readUpstreamBinary, validate } from "./schema.js"
import { checkHistory, compare, execute } from "./evaluate.js"

const digest = (data) => createHash("sha256").update(data).digest("hex")
const path = (id) => root + "fixtures/" + id + ".json"
const provenance = ({ command, platforms, ...rest }) => rest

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
    compare(provenance(reference), provenance(f.reference), "provenance")
    compare(digest(readFileSync(file)), f.sourceHash, "scenario digest")
    await execute(s, writer, reader, result)
    compare(f.observation, await writer.send({ op: "inspect", doc: s.fixture }), "pinned writer")
    await writer.send({ op: "reset" })
    await evaluateFixture(s, writer, reader, result)
  }
}
export async function evaluateFixture(s, writer, reader, result) {
  const { payload, observation } = readFixture(s.id)
  for (const [index, doc] of ["document", "changes"].entries()) {
    result.operation = { op: "import", doc }
    const actor = index === 0 ? "eeee" : "eeef"
    if (doc === "document") await reader.send({ op: "load", doc, actor, data: payload.document })
    else {
      await reader.send({ op: "create", doc, actor })
      await reader.send({ op: "apply", doc, data: payload.changes })
    }
    const actual = await reader.send({ op: "inspect", doc })
    checkHistory(actual)
    result.observations[doc] = actual
    compare(observation, actual, doc)

    // Exercise a post-import write and reload, ensuring imported history stays intact.
    const key = "__post_import"
    result.operation = { op: "post-import-edit", doc }
    await reader.send({ op: "edit", doc, do: [["put", [key], { bool: true }]] })
    const edited = await reader.send({ op: "inspect", doc })
    checkHistory(edited)
    compare({ ...observation.state, [key]: { bool: true } }, edited.state, doc + "/post-edit/state")
    compare(observation.objects, edited.objects, doc + "/post-edit/objects")
    compare(observation.conflicts, edited.conflicts, doc + "/post-edit/conflicts")
    for (const [hash, deps] of Object.entries(observation.graph)) {
      compare(deps, edited.graph[hash], doc + "/post-edit/graph/" + hash)
    }
    compare(
      Object.keys(observation.graph).length + 1,
      Object.keys(edited.graph).length,
      doc + "/post-edit/changeCount",
    )
    compare(1, edited.heads.length, doc + "/post-edit/headCount")
    compare(observation.heads, edited.graph[edited.heads[0]], doc + "/post-edit/new-head-deps")

    const bytes = await reader.send({ op: "save", doc })
    const reloadDoc = doc + "_reloaded"
    await reader.send({ op: "load", doc: reloadDoc, actor: index === 0 ? "fffe" : "ffff", data: bytes })
    const reloaded = await reader.send({ op: "inspect", doc: reloadDoc })
    checkHistory(reloaded)
    compare(edited, reloaded, doc + "/post-edit/reload")
  }
}

export function verifyUpstreamManifest() {
  const dir = root + "fixtures/upstream/"
  const manifestPath = dir + "manifest.json"
  if (!existsSync(dir)) return 0
  if (!existsSync(manifestPath)) throw Error("missing upstream provenance manifest " + manifestPath)
  const manifest = read(manifestPath)
  compare(1, manifest.format, "upstream manifest format")
  if (!Array.isArray(manifest.files)) throw Error("upstream manifest missing files array")
  const declared = new Set(["manifest.json"])
  for (const entry of manifest.files) {
    for (const field of ["file", "sha256", "repository", "revision", "path", "license", "outcome"]) {
      if (typeof entry[field] !== "string" || !entry[field])
        throw Error("upstream manifest entry missing " + field)
    }
    readUpstreamBinary(entry.file, entry.sha256)
    declared.add(entry.file)
  }
  for (const rel of readdirSync(dir, { recursive: true })) {
    const full = dir + rel
    if (rel === "manifest.json" || declared.has(rel)) continue
    if (existsSync(full) && !readdirSync(dir).includes(rel + "/")) {
      try {
        readFileSync(full)
        throw Error("untracked upstream binary " + rel)
      } catch (e) {
        if (e.code !== "EISDIR") throw e
      }
    }
  }
  return manifest.files.length
}
