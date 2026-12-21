import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { root, read, readUpstreamBinary, validate } from "./schema.js"
import {
  checkHistory,
  compare,
  compareWithOracle,
  Difference,
  execute,
  InconclusiveError,
} from "./evaluate.js"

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
async function applyOrderedChanges(adapter, doc, actor, changes, pathPrefix) {
  await adapter.send({ op: "create", doc, actor })
  let obs
  for (const [i, change] of changes.entries()) {
    await adapter.send({ op: "apply", doc, data: [change] })
    obs = await adapter.send({ op: "inspect", doc })
    checkHistory(obs)
    // Dependencies-first without duplicates requires each change to add exactly one reachable node.
    compare(i + 1, Object.keys(obs.graph).length, pathPrefix + "/order/" + i)
  }
  if (!obs) {
    obs = await adapter.send({ op: "inspect", doc })
    checkHistory(obs)
  }
  return obs
}

export async function evaluateFixture(s, writer, reader, result, oracle) {
  const { payload, observation } = readFixture(s.id)
  for (const [index, doc] of ["document", "changes"].entries()) {
    delete result.step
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

    // Exercise a post-import write, save/load and change export, ensuring imported history stays intact.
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

    result.operation = { op: "post-import-save", doc }
    const bytes = await reader.send({ op: "save", doc })
    const reloadDoc = doc + "_reloaded"
    await reader.send({ op: "load", doc: reloadDoc, actor: index === 0 ? "fffe" : "ffff", data: bytes })
    const reloaded = await reader.send({ op: "inspect", doc: reloadDoc })
    checkHistory(reloaded)
    compare(edited, reloaded, doc + "/post-edit/reload")

    result.operation = { op: "post-import-changes", doc }
    const exportedChanges = await reader.send({ op: "changes", doc, since: [] })
    compare(Object.keys(edited.graph).length, exportedChanges.length, doc + "/post-edit/changes-count")
    const changesDoc = doc + "_changes"
    await reader.send({ op: "create", doc: changesDoc, actor: index === 0 ? "fffc" : "fffd" })
    await reader.send({ op: "apply", doc: changesDoc, data: exportedChanges })
    const reapplied = await reader.send({ op: "inspect", doc: changesDoc })
    checkHistory(reapplied)
    compare(edited, reapplied, doc + "/post-edit/changes-reload")

    // With an oracle, independently validate the candidate's encoded document and changes.
    if (oracle) {
      result.operation = { op: "oracle-verify-post-import-document", doc }
      await oracle.send({ op: "reset" })
      await oracle.send({ op: "load", doc: "from_doc", actor: "f001", data: bytes })
      const oracleFromDoc = await oracle.send({ op: "inspect", doc: "from_doc" })
      checkHistory(oracleFromDoc)
      compare(edited, oracleFromDoc, "oracle/" + doc + "/post-edit/document")

      result.operation = { op: "oracle-verify-post-import-changes", doc }
      const oracleFromChanges = await applyOrderedChanges(
        oracle,
        "from_changes",
        "f002",
        exportedChanges,
        "oracle/" + doc + "/post-edit/changes",
      )
      compare(edited, oracleFromChanges, "oracle/" + doc + "/post-edit/changes")
    }
  }

  // With an oracle, also author the fixture scenario from scratch on the candidate and verify
  // that the oracle decodes both the candidate's fresh document and fresh changes identically.
  if (oracle) {
    await reader.send({ op: "reset" })
    await execute(s, reader, reader, result)
    delete result.step
    result.operation = { op: "oracle-verify-fresh-observation", doc: s.fixture }
    const authored = await reader.send({ op: "inspect", doc: s.fixture })
    checkHistory(authored)
    const oracleCaps = (await oracle.hello()).capabilities
    const readerCaps = (await reader.hello()).capabilities
    const compareConflicts =
      oracleCaps.includes("conflicts@1") && readerCaps.includes("conflicts@1")
    const hasCV = (caps) => caps.includes("conflict-values@1") || caps.includes("conflicts@1")
    const compareConflictValues = hasCV(oracleCaps) && hasCV(readerCaps)
    compareWithOracle(
      { [s.fixture]: observation },
      { [s.fixture]: authored },
      { compareConflicts, compareConflictValues },
    )
    result.operation = { op: "oracle-verify-fresh-save", doc: s.fixture }
    const freshDoc = await reader.send({ op: "save", doc: s.fixture })
    result.operation = { op: "oracle-verify-fresh-changes-export", doc: s.fixture }
    const freshChanges = await reader.send({ op: "changes", doc: s.fixture, since: [] })

    result.operation = { op: "oracle-verify-fresh-document", doc: s.fixture }
    await oracle.send({ op: "reset" })
    await oracle.send({ op: "load", doc: "fresh_doc", actor: "f003", data: freshDoc })
    const oracleFreshDoc = await oracle.send({ op: "inspect", doc: "fresh_doc" })
    checkHistory(oracleFreshDoc)
    compare(authored, oracleFreshDoc, "oracle/fresh/document")

    result.operation = { op: "oracle-verify-fresh-changes", doc: s.fixture }
    compare(Object.keys(authored.graph).length, freshChanges.length, "oracle/fresh/changes/count")
    const oracleFreshChanges = await applyOrderedChanges(
      oracle,
      "fresh_changes",
      "f004",
      freshChanges,
      "oracle/fresh/changes",
    )
    compare(authored, oracleFreshChanges, "oracle/fresh/changes")
  }
}

export function evaluateFixtureWithOracle(oracle) {
  return async (s, writer, reader, result) => {
    const info = await oracle.hello()
    const missing = s.requires.filter((c) => !info.capabilities.includes(c))
    if (missing.length) throw Error("oracle lacks required capabilities: " + missing.join(", "))
    result.oracle = oracle.name + "@" + oracle.version
    try {
      await evaluateFixture(s, writer, reader, result, oracle)
    } catch (e) {
      if (e instanceof Difference || e instanceof InconclusiveError) throw e
      throw e
    }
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
