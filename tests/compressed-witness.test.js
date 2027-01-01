import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { constants, deflateRawSync, deflateSync, inflateRawSync } from "node:zlib"
import { chunk, Cursor, uleb } from "../runner/format.js"
import { listCounterEdit } from "../runner/list-counter-model.js"
import { reconstructDocument } from "../runner/read-reconstruction.js"
import {
  verifyCompressedListCounterDocument, verifyCounterDocument, verifyListCounterDocument, verifyListDocument,
  verifyMapDocument, verifyRegisterDocument,
} from "../runner/register-document-witness.js"

const MiB = 1024 * 1024
const counter = i => ({ counter: String(i) })
const create = actor => listCounterEdit([], actor, ["put", ["l"], { list: [] }])

// 52 insertions of the widest counter: 260 value bytes, one distinct value.
const repeated = Array.from({ length: 52 }).reduce((h, _, i) => listCounterEdit(h, "aa", ["insert", ["l", i], counter(2147483647)]), create("aa"))

// Sixteen actors edit side by side, three times over, each after the whole round
// before it. Their parents, in hash order, are long runs of irregular indices.
function rounds() {
  const actors = Array.from({ length: 16 }, (_, i) => (i + 1).toString(16).padStart(2, "0"))
  const wide = i => 2147483647 - i * 7919 * 1009
  let history = create("01"), n = 0
  for (const inc of [false, true, false]) {
    const before = history
    history = [...before, ...actors.map(actor =>
      listCounterEdit(before, actor, inc ? ["inc", ["l", 0], String(wide(n++))] : ["insert", ["l", 0], counter(wide(n++))]).at(-1))]
  }
  while (history.length < 64) history = listCounterEdit(history, "01", ["inc", ["l", 0], String(-wide(n++))])
  return history
}
const joined = rounds()

// Saves by the public APIs of Rust 0.13.0 (5d528e77734afda035495be74805fbf32004ee8f)
// and JavaScript 3.6.0 (bc2d09ef52672fc7b1453d249c2995e9345ea381), byte for byte
// the same, after each received every change above. Both loaded them again.
const saves = {
  repeated: "856f4a83ce0fb3720093010101aa01e98a341dc62e0eb704306ac4f0a29f91aef780224ff0f898c68d7a750ef455140701020302130223024004430456020c01040204110413071505210223023402420456045f0b80010235003501350135007f0034017f003301350700013400000134010002330000017e000232017f016c00343500350101347f0234017f003458fbffffff7ff6ff239b0000350034",
  joined: "856f4a8393685fc200f40510010101020103010401050106010701080109010a010b010c010d010e010f011001b9e8cea1a8ddbf32bf9bf017a363820778c180638800acff5ee09868b8bf34d50701340314130e230340084b4156030e01040204110a13131505213523123406420b560b5fac028001098101128301080200510102030405060708090a0b0c0d0e0f000102030405060708090a0b0c0d0e0f000102030405060708090a0b0c0d0e0f0f0002017f7f0e007e027f0e007e027f0e007f020e0102010f007f010f007f010f000f01c000007f00100121100e01e5c7c90d8020100040612fd068ac95b86238165bb6030b617e732eaf51b8b6e6aa1d1968285099ec5ebe5e2164341e7754644a32d781bb3c8d117c21b5b5c5ddfdc0000700013f0000013f0100020f0f0010100f000f00017e00040e007f7c0f007f020f007f7e0e007f016c003f7e000f0f00510e0d0c0b0a090807060504030201000f000102030405060708090a0b0c0d0e0f0e0d0c0b0a090807060504030201007e01030f017f710e007e7e010f007f7f0e0001010f10100f7e02010f05100110050f017e00580f54105810540f5805c1ef33c2600007f077cff76f7ede45aa2569a12c15a330a176277438cdaf35695a5d582eaa13cdd55d73b98ca3f97cd2faa8442ab67940b507fd889633d229bdf508e7546d06645a3afcbaa63781a64a8b5db942aff3e93baa2c86ebb430f86b50b9f0daa2572b6a875e7e650d7a518ef5e9aef8ac911d46ae91edd6ae4e52b950836cb17f4d22189d17b22995ba6483cbf6c8ba191d90a4e21c9204df1b9135abfa4356b5a331e185b549ac38a6dd98d5fb32020ed70558219e4750db3fc69ca51e629e7fdbc38232ce2064867710e6320216a542129cd1e41161ad1896726c04d19610428c390b222ed6fd58d63fbcf08bb5226698935bf85a892aa673be7b78d9611d8cf1f8048f74de869b4bbdc26506df31a57cf7e1e4db26262de513139a68c12170bfb06ddbc63f7e000f1e007f101f001000710102030405060708090a0b0c0d0e0f7f050e017f700f003f",
}

// Take a save apart into its two directories and put it back with a correct
// checksum. Nothing is decoded here beyond the framing.
const fail = message => { throw Error(message) }
function split(hex) {
  const file = new Cursor(Buffer.from(hex, "hex"), fail)
  file.take(9)
  const body = file.sized(), c = new Cursor(body, fail)
  for (let n = c.uleb(); n; n--) c.sized()
  for (let n = c.uleb(); n; n--) c.take(32)
  const front = body.subarray(0, c.at)
  const [history, operations] = [0, 1].map(() => Array.from({ length: c.uleb() }, () => [c.uleb(), c.uleb()]))
  const read = list => list.map(([spec, length]) => [spec, c.take(length)])
  return { front, history: read(history), operations: read(operations), back: body.subarray(c.at) }
}
function body({ front, history, operations, back }) {
  const both = [history, operations]
  return Buffer.concat([front, ...both.flatMap(list => [uleb(list.length), ...list.flatMap(([spec, data]) => [uleb(spec), uleb(data.length)])]),
    ...both.flatMap(list => list.map(([, data]) => data)), back])
}
const join = doc => chunk(0, body(doc)).toString("hex")
const map = (doc, change) => ({ ...doc, history: doc.history.map(c => change(c, "history")), operations: doc.operations.map(c => change(c, "operations")) })
const plain = hex => map(split(hex), ([spec, data]) => spec & 8 ? [spec ^ 8, inflateRawSync(data)] : [spec, data])
const pack = ([spec, data], options) => [spec | 8, deflateRawSync(data, options)]
// Replace one plain column of the joined save, by directory and plain spec.
const base = plain(saves.joined)
const swap = (directory, spec, ...columns) => ({ ...base, [directory]: base[directory].flatMap(c => c[0] === spec ? columns : [c]) })
const column = (directory, spec) => base[directory].find(c => c[0] === spec)[1]

const verify = (doc, history = joined) => verifyCompressedListCounterDocument(typeof doc === "string" ? doc : join(doc), history)
const refuses = (doc, kind, message, label) => assert.throws(() => verify(doc), { kind, message }, label)

test("saves by both pinned products compress either directory, and name the columns they compressed", () => {
  for (const [name, history, size, codes] of [
    ["repeated", repeated, 158, { history: [], operations: [0x57] }],
    ["joined", joined, 767, { history: [0x43], operations: [0x57] }],
  ]) {
    const hex = saves[name]
    assert.equal(hex.length / 2, size)
    assert.equal(join(split(hex)), hex)
    assert.deepEqual(verify(hex, history), codes, name)
    // The older witness still refuses the file, but not its expanded twin.
    assert.throws(() => verifyListCounterDocument(hex, history), { kind: "unsupported", message: "compressed column" })
    const expanded = join(plain(hex))
    assert.equal(verifyListCounterDocument(expanded, history), undefined)
    assert.deepEqual(verify(expanded, history), { history: [], operations: [] })
    assert.throws(() => verify(hex, history.slice(0, -1)), { kind: "invalid", message: /change count/ })
  }
  for (const check of [reconstructDocument, verifyRegisterDocument, verifyMapDocument, verifyListDocument, verifyCounterDocument]) {
    assert.throws(() => check(saves.joined, joined), { kind: "unsupported", message: "compressed column" }, check.name)
  }
  assert.deepEqual(verify({ front: Buffer.from([0, 0]), history: [], operations: [], back: Buffer.alloc(0) }, []), { history: [], operations: [] })
})

test("any mix of plain and compressed columns has the same meaning, whatever the compressor did", () => {
  const specs = {
    history: [0x01, 0x03, 0x13, 0x23, 0x40, 0x43, 0x56],
    operations: [0x01, 0x02, 0x11, 0x13, 0x15, 0x21, 0x23, 0x34, 0x42, 0x56, 0x57, 0x80, 0x81, 0x83],
  }
  for (const directory of ["history", "operations"]) {
    assert.deepEqual(base[directory].map(c => c[0]), specs[directory])
    // 0x1b beside 0x15 is in order: the stored numbers descend, the specs do not.
    for (const spec of specs[directory]) {
      const doc = swap(directory, spec, pack([spec, column(directory, spec)]))
      assert.deepEqual(verify(doc), { history: [], operations: [], [directory]: [spec] }, `${directory} ${spec}`)
    }
  }
  for (const options of [{}, { level: 0 }, { level: 9 }, { strategy: constants.Z_FIXED }, { strategy: constants.Z_HUFFMAN_ONLY }]) {
    assert.deepEqual(verify(map(base, c => pack(c, options))), specs)
  }
  const alternate = map(base, c => c[0] & 1 ? pack(c) : c)
  assert.deepEqual(verify(alternate), { history: specs.history.filter(s => s & 1), operations: specs.operations.filter(s => s & 1) })
})

test("the checksum covers the document as stored, not as expanded", () => {
  const stored = body(split(saves.joined)), expanded = body(base)
  const sum = data => createHash("sha256").update(Buffer.concat([Buffer.from([0]), uleb(data.length), data])).digest().subarray(0, 4)
  const file = checksum => chunk(0, stored, { checksum }).toString("hex")
  assert.equal(file(sum(stored)), saves.joined)
  refuses(file(sum(expanded)), "invalid", "chunk-checksum")
  refuses(saves.joined.slice(0, -2) + "00", "invalid", "chunk-checksum")
})

test("a compressed column is exactly one complete, nonempty raw DEFLATE stream", () => {
  for (const [directory, spec] of [["history", 0x01], ["history", 0x43], ["operations", 0x23], ["operations", 0x57], ["operations", 0x83]]) {
    const data = column(directory, spec), label = `${directory} ${spec}`
    const stored = bytes => swap(directory, spec, [spec | 8, bytes])
    for (const level of [0, 9]) {
      const whole = deflateRawSync(data, { level })
      verify(stored(whole))
      for (let n = 0; n < whole.length; n++) refuses(stored(whole.subarray(0, n)), "invalid", /^malformed compressed column/, `${label} cut to ${n}`)
      for (const extra of [Buffer.from([0]), deflateRawSync(""), whole]) {
        refuses(stored(Buffer.concat([whole, extra])), "invalid", /^trailing data in compressed column/, label)
      }
    }
    refuses(stored(deflateSync(data)), "invalid", /^malformed compressed column/, label) // with a zlib header
    refuses(stored(Buffer.from([7])), "invalid", /^malformed compressed column/, label) // reserved block type
    refuses(stored(deflateRawSync("")), "invalid", /^empty compressed column/, label)
    refuses(stored(deflateRawSync("", { level: 0 })), "invalid", /^empty compressed column/, label)
  }
})

test("order, uniqueness and support follow the plain spec", () => {
  for (const [directory, spec] of [["history", 0x43], ["operations", 0x13], ["operations", 0x57]]) {
    const one = [spec, column(directory, spec)], two = pack(one)
    for (const pair of [[one, two], [two, one], [two, two]]) refuses(swap(directory, spec, ...pair), "invalid", "column-unique")
  }
  // The stored numbers 0x15 and 0x1b ascend, but the specs do not.
  const [element, key] = [0x13, 0x15].map(spec => [spec, column("operations", spec)])
  const reordered = swap("operations", 0x13)
  reordered.operations = reordered.operations.flatMap(c => c[0] === 0x15 ? [key, pack(element)] : [c])
  refuses(reordered, "invalid", "column-order")
  const some = Buffer.from([1])
  refuses({ ...base, operations: [...base.operations, pack([0x91, some])] }, "unsupported", "column 0x91")
  refuses({ ...base, history: [...base.history, pack([0x57, some])] }, "unsupported", "column 0x57")
  refuses(swap("operations", 0x80), "invalid", "missing column 0x80")
})

test("expanded columns meet every rule for plain ones", () => {
  const raw = Buffer.from(column("operations", 0x57))
  const packed = (directory, spec, data) => swap(directory, spec, pack([spec, data]))
  refuses(packed("operations", 0x57, raw.subarray(0, -1)), "invalid", /^wrong value for/)
  refuses(packed("operations", 0x57, Buffer.concat([raw, Buffer.from([0])])), "invalid", "extra value data")
  raw[raw.length - 1] ^= 1
  refuses(packed("operations", 0x57, raw), "invalid", /^wrong value for/)
  refuses(packed("operations", 0x34, Buffer.from([65])), "invalid", /^column-equal-length/)
  refuses(packed("operations", 0x42, Buffer.from([0, 64])), "invalid", /^null run/)
  refuses(packed("operations", 0x42, Buffer.from([0xc0, 0x80, 0, 1])), "invalid", "leb-shortest")
  refuses(packed("history", 0x56, Buffer.from([0xc0, 0])), "invalid", "unexpected end of data")
  const deps = column("history", 0x43)
  refuses(packed("history", 0x43, Buffer.concat([deps, Buffer.from([1, 0])])), "invalid", "extra dependency indices")
})

test("plain and expanded column data of both directories share 1 MiB", () => {
  const limit = `column data exceeds ${MiB}`
  // Value bytes of this size are wrong, but only found so once within the limit.
  const filled = (doc, size) => ({ ...doc, operations: doc.operations.map(c => c[0] === 0x57 ? pack([0x57, Buffer.alloc(size)]) : c) })
  const total = list => list.reduce((n, [, data]) => n + data.length, 0)
  const others = base.operations.filter(c => c[0] !== 0x57), used = total(base.history) + total(others)
  // The limit is the same whichever of the other columns are compressed. Plain
  // ones count on either side of the values and in the other directory.
  for (const [label, choose] of [
    ["plain", () => false], ["compressed", () => true], ["history", (c, directory) => directory === "history"],
    ["operations", (c, directory) => directory === "operations"], ["alternate", c => c[0] & 1],
  ]) {
    const doc = map(base, (c, directory) => c[0] !== 0x57 && choose(c, directory) ? pack(c) : c)
    refuses(filled(doc, MiB - used), "invalid", /^wrong value for/, label)
    refuses(filled(doc, MiB - used + 1), "unsupported", limit, label)
  }
  // Large plain values leave little for a later column, in a file within 1 MiB.
  const room = 4096, values = [0x57, Buffer.alloc(MiB - room)]
  const before = used - total(others.filter(c => c[0] >= 0x80))
  const counts = size => ({ ...base, operations: base.operations.map(c => c[0] === 0x57 ? values : c[0] === 0x80 ? pack([0x80, Buffer.alloc(size)]) : c) })
  assert(join(counts(room)).length / 2 < MiB)
  refuses(counts(room - before), "invalid", "null run in column 0x80")
  refuses(counts(room - before + 1), "unsupported", limit)
  // Nothing remains for even one byte, though an empty stream is still just that.
  const last = data => ({ ...base, operations: base.operations.map(c => c[0] === 0x80 ? pack([0x80, data]) : c) })
  refuses(filled(last(column("operations", 0x80)), MiB - before), "unsupported", limit)
  refuses(filled(last(Buffer.alloc(0)), MiB - before), "invalid", "empty compressed column 0x80")
  // The stored file stays small. Each call starts with a full budget.
  const large = join(filled(base, 8 * MiB))
  assert(large.length / 2 < 16 * 1024)
  refuses(large, "unsupported", limit)
  verify(saves.joined)
})
