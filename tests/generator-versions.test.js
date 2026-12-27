import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { generate, MODELLED, PROFILES } from "../generators/random.js"

// Snapshot the inputs to replay, not descriptions or JSON object key order.
// Include derived conflict patches (43), unanimous writes (44), graphemes (46),
// empty block spans (48) and a counter diff omitted by limits v2 (730).
function sample(profile) {
  const hash = createHash("sha256")
  const sources = new Set()
  for (const seed of [42, 43, 44, 46, 48, 730]) {
    for (const disjoint of MODELLED.includes(profile) ? [false] : [false, true]) {
      const { source, basis, requires, steps } = generate(seed, { profile, disjoint })
      sources.add(source)
      hash.update(JSON.stringify([basis, requires, steps], (_, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
          : value,
      ))
    }
  }
  assert.equal(sources.size, 1, profile)
  return [[...sources][0], hash.digest("hex")]
}

const digests = {
  "generators/random.js v3 (core)": "3b6ceac4c6b8cd2778d176b430c935cc1792fe3df741f49ad436dfd42bfbda45",
  "generators/random.js v3 (seq)": "18b03b5fadece414c730c42ea7468e665259b17cb6f4dd8616498043f209309d",
  "generators/random.js v3 (history)": "a8900e8d646156032a965f6283e4ab9475212089819ea1190662e06291933ddf",
  "generators/random.js v3 (rich)": "4d11fc6f571263d733373e793cc1dc0f560913c4a0d795e2701273afe49c636f",
  "generators/random.js v3 (marks)": "d13c84a963837f33f35f362f1be200bafef7bbe5b384476946879c2951663941",
  "generators/random.js v3 (spans)": "5e1055a0e36555b5184c3352bff22a2d817c1c34cc9bf554aa60dda49e3a8091",
  "generators/random.js v3 (graphemes)": "751ebd00f7f1a6c4f73e1518331c057b3e1737538841001de3565aeeef43d183",
  "generators/cursors.js v2 (cursors)": "7a6c88cd0fa1d969a8c252643cc825fbb4c51051b64acaeb24e797329bc91369",
  "generators/cursors.js v2 (elements)": "e994400f8d9fa17662d4209375df844b5d99c3ebd274919678b4c4b86d95d151",
  "generators/cursors.js v3 (blocks)": "82d07ba40a9a50dca59b23edee29ad35a329a6cf33543fc2805da451a514ca6d",
  "generators/cursors.js v3 (transfer)": "6e77306e7384100064ceaa4aed315f7f202d2e627ff821cccfa7cf2fc1c5e915",
  "generators/sync.js v2 (sync)": "8d0fd74d5295bc1b07c226c9abd7c410ea5c570478b5d262ef371b4de94b7c50",
  "generators/conflicts.js v2 (conflicts)": "ea6cd77d7e6cc86ec69da7fb9a9e506fb4b6bedd3b26d7f8424432100ce79ee5",
  "generators/values.js v2 (values)": "60ffacf6f877e95c76869c9cdd82bf5f3e503f889e80b57a87a05da9463beca8",
  "generators/values.js v1 (pastvalues)": "e38eb7b04ddb9ff18003cb26296e128165436a77dc1d950eafd08d7b666fc318",
  "generators/patches.js v2 (patches)": "7e377a1dc5df7725134ea09e07a3a82528ff19b636974a1c5433aba3934a688f",
  "generators/incremental.js v1 (incremental)": "89f2454257ae76843f8f24ac11c8264cd6a73be70ac5aaed4c6fb36f3eae28f2",
  "generators/limits.js v2 (limits)": "d9401cdeecc76ff7718455a516849a679c0b2034751ef58d00a1fe376e21a017",
  "generators/limits.js v1 (wide)": "f604d1c125dfbf2e02aa8c9c311eaf97c8d9045670f8e7f30b47498a6d16330b",
  "generators/long.js v1 (long)": "b0d2422ecb8961b0f079c03adb218abe48e7fe2c81f44d97fd0addb5ec8acf99",
}

test("sampled schedules match their profile versions", () => {
  assert.deepEqual(Object.fromEntries(PROFILES.map(sample)), digests)
})
