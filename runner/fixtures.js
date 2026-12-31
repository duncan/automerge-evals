import { createHash } from "node:crypto"
import { existsSync, readdirSync, writeFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { root, read, readUpstreamBinary, validate } from "./schema.js"
import { changeWitness, inspectFile } from "./format.js"
import {
  Difference,
  checkHistory,
  compare,
  compareContents,
  compareObservations,
  compareWithOracle,
  execute,
  inspect,
} from "./evaluate.js"

const digest = (data) => createHash("sha256").update(data).digest("hex")
const path = (id) => root + "fixtures/" + id + ".json"
// Every fixture comes from the same release, so its pin is stored once.
const REFERENCE = root + "fixtures/reference.json"
const pin = ({ package: name, version, tag, revision, source }) => ({ package: name, version, tag, revision, source })
// Rewording a scenario does not change the fixture. Changing what it does or saves would.
export const stepsHash = (s) => digest(JSON.stringify([s.fixture, s.steps]))

export function writeReference(adapter) {
  writeFileSync(REFERENCE, JSON.stringify(pin(adapter), null, 2) + "\n")
}
export function checkReference(adapter) {
  compare(read(REFERENCE), pin(adapter), "provenance")
}

export function generateFixture() {
  return async (s, writer, reader, result) => {
    await execute(s, writer, reader, result)
    const doc = s.fixture
    const observation = await inspect(s, writer, doc)
    checkHistory(observation)
    const payload = {
      document: await writer.send({ op: "save", doc }),
      changes: await writer.send({ op: "changes", doc, since: [] }),
    }
    const fixture = {
      format: 1,
      id: s.id,
      stepsHash: stepsHash(s),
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

export function verifyFixture() {
  return async (s, writer, reader, result) => {
    const f = readFixture(s.id)
    compare(f.stepsHash, stepsHash(s), "scenario steps digest")
    await execute(s, writer, reader, result)
    compare(f.observation, await inspect(s, writer, s.fixture), "pinned writer")
    await writer.send({ op: "reset" })
    await evaluateFixture(s, writer, reader, result)
  }
}
async function applyOrderedChanges(s, adapter, doc, actor, changes, pathPrefix) {
  await adapter.send({ op: "create", doc, actor })
  let obs
  for (const [i, change] of changes.entries()) {
    await adapter.send({ op: "apply", doc, data: [change] })
    obs = await inspect(s, adapter, doc)
    checkHistory(obs)
    // Dependencies-first without duplicates requires each change to add exactly one reachable node.
    compare(i + 1, Object.keys(obs.graph).length, pathPrefix + "/order/" + i)
  }
  if (!obs) {
    obs = await inspect(s, adapter, doc)
    checkHistory(obs)
  }
  return obs
}

// The pinned document, not the candidate's edit or the number of visible values,
// determines the first operation counter. Document change column 0x13 is maxOp.
function postImportStart({ document }) {
  const { broken, chunks } = inspectFile(Buffer.from(document, "hex"))
  if (broken.size || chunks.length !== 1 || chunks[0].kind !== "document")
    throw Error("expected one valid pinned fixture document")
  const counters = chunks[0].changes.get(0x13)
  const next = counters.reduce((max, n) => Math.max(max, n), 0) + 1
  if (!Number.isSafeInteger(next)) throw Error("unsupported fixture operation range")
  return String(next)
}

function checkPostImport(doc, actor, key, start, original, edited, bytes) {
  const path = doc + "/post-edit/change"
  let change
  try {
    change = changeWitness(bytes)
  } catch (error) {
    throw new Difference(path, "one root boolean assignment", error.message)
  }
  const hash = edited.heads[0]
  compare({
    actor, seq: "1", start, time: "0", message: "", suffix: "", deps: original.heads,
    ops: [{ id: `${start}@${actor}`, key, value: { bool: true }, pred: [] }], hash,
  }, change, path)
  compare({ ...original.actors, [hash]: actor }, edited.actors, doc + "/post-edit/actors")
}

export async function evaluateFixture(s, writer, reader, result, oracle) {
  const { payload, observation } = readFixture(s.id)
  const start = postImportStart(payload)
  for (const [index, doc] of ["document", "changes"].entries()) {
    delete result.step
    result.operation = { op: "import", doc }
    const actor = index === 0 ? "eeee" : "eeef"
    if (Object.values(observation.actors).includes(actor) || Object.hasOwn(observation.state, "__post_import"))
      throw Error("fixture already uses the post-import actor or key")
    if (doc === "document") await reader.send({ op: "load", doc, actor, data: payload.document })
    else {
      await reader.send({ op: "create", doc, actor })
      await reader.send({ op: "apply", doc, data: payload.changes })
    }
    const actual = await inspect(s, reader, doc)
    checkHistory(actual)
    result.observations[doc] = actual
    compareObservations(observation, actual, doc)

    // Exercise a post-import write, save/load and change export, ensuring imported history stays intact.
    const key = "__post_import"
    result.operation = { op: "post-import-edit", doc }
    await reader.send({ op: "edit", doc, do: [["put", [key], { bool: true }]] })
    const edited = await inspect(s, reader, doc)
    checkHistory(edited)
    const state = { ...observation.state, [key]: { bool: true } }
    compareContents({ ...observation, state }, edited, doc + "/post-edit")
    for (const [hash, deps] of Object.entries(observation.graph)) {
      // Dependencies are arrays. Report a missing hash as null so JSON retains the actual value.
      compare(deps, edited.graph[hash] ?? null, doc + "/post-edit/graph/" + hash)
    }
    compare(
      Object.keys(observation.graph).length + 1,
      Object.keys(edited.graph).length,
      doc + "/post-edit/changeCount",
    )
    compare(1, edited.heads.length, doc + "/post-edit/headCount")
    compare(observation.heads, edited.graph[edited.heads[0]], doc + "/post-edit/new-head-deps")

    result.operation = { op: "post-import-save", doc }
    const bytes = await reader.send({ op: "save", doc })
    const reloadDoc = doc + "_reloaded"
    await reader.send({ op: "load", doc: reloadDoc, actor: index === 0 ? "fffe" : "ffff", data: bytes })
    const reloaded = await inspect(s, reader, reloadDoc)
    checkHistory(reloaded)
    compareObservations(edited, reloaded, doc + "/post-edit/reload")

    result.operation = { op: "post-import-changes", doc }
    const exportedChanges = await reader.send({ op: "changes", doc, since: [] })
    compare(Object.keys(edited.graph).length, exportedChanges.length, doc + "/post-edit/changes-count")
    const changesDoc = doc + "_changes"
    await reader.send({ op: "create", doc: changesDoc, actor: index === 0 ? "fffc" : "fffd" })
    await reader.send({ op: "apply", doc: changesDoc, data: exportedChanges })
    const reapplied = await inspect(s, reader, changesDoc)
    checkHistory(reapplied)
    compareObservations(edited, reapplied, doc + "/post-edit/changes-reload")

    // With an oracle, independently validate the candidate's encoded document and changes.
    if (oracle) {
      result.operation = { op: "oracle-verify-post-import-document", doc }
      await oracle.send({ op: "reset" })
      await oracle.send({ op: "load", doc: "from_doc", actor: "f001", data: bytes })
      const oracleFromDoc = await inspect(s, oracle, "from_doc")
      checkHistory(oracleFromDoc)
      compareObservations(edited, oracleFromDoc, "oracle/" + doc + "/post-edit/document")

      result.operation = { op: "oracle-verify-post-import-changes", doc }
      const oracleFromChanges = await applyOrderedChanges(
        s,
        oracle,
        "from_changes",
        "f002",
        exportedChanges,
        "oracle/" + doc + "/post-edit/changes",
      )
      compareObservations(edited, oracleFromChanges, "oracle/" + doc + "/post-edit/changes")
    }
    // The protocol places the single new tip last. Only the oracle checks every prefix.
    result.operation = { op: "post-import-witness", doc }
    checkPostImport(doc, actor, key, start, observation, edited, exportedChanges.at(-1))
  }

  // With an oracle, also author the fixture scenario from scratch on the candidate and verify
  // that the oracle decodes both the candidate's fresh document and fresh changes identically.
  if (oracle) {
    await reader.send({ op: "reset" })
    await execute(s, reader, reader, result)
    delete result.step
    result.operation = { op: "oracle-verify-fresh-observation", doc: s.fixture }
    const authored = await inspect(s, reader, s.fixture)
    checkHistory(authored)
    compareWithOracle({ [s.fixture]: observation }, { [s.fixture]: authored })
    result.operation = { op: "oracle-verify-fresh-save", doc: s.fixture }
    const freshDoc = await reader.send({ op: "save", doc: s.fixture })
    result.operation = { op: "oracle-verify-fresh-changes-export", doc: s.fixture }
    const freshChanges = await reader.send({ op: "changes", doc: s.fixture, since: [] })

    result.operation = { op: "oracle-verify-fresh-document", doc: s.fixture }
    await oracle.send({ op: "reset" })
    await oracle.send({ op: "load", doc: "fresh_doc", actor: "f003", data: freshDoc })
    const oracleFreshDoc = await inspect(s, oracle, "fresh_doc")
    checkHistory(oracleFreshDoc)
    compareObservations(authored, oracleFreshDoc, "oracle/fresh/document")

    result.operation = { op: "oracle-verify-fresh-changes", doc: s.fixture }
    compare(Object.keys(authored.graph).length, freshChanges.length, "oracle/fresh/changes/count")
    const oracleFreshChanges = await applyOrderedChanges(
      s,
      oracle,
      "fresh_changes",
      "f004",
      freshChanges,
      "oracle/fresh/changes",
    )
    compareObservations(authored, oracleFreshChanges, "oracle/fresh/changes")
  }
}

export function evaluateFixtureWithOracle(oracle) {
  return async (s, writer, reader, result) => {
    const info = await oracle.hello()
    const missing = s.requires.filter((c) => !info.capabilities.includes(c))
    if (missing.length) throw Error("oracle lacks required capabilities: " + missing.join(", "))
    result.oracle = oracle.name + "@" + oracle.version
    await evaluateFixture(s, writer, reader, result, oracle)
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
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/")
    if (!entry.isDirectory() && !declared.has(file)) throw Error("untracked upstream binary " + file)
  }
  return manifest.files.length
}
