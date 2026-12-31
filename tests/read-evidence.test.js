import assert from "node:assert/strict"
import { test } from "node:test"
import { reconstructBatch, reconstructDocument } from "../runner/read-reconstruction.js"
import { readVectors } from "../runner/read-vectors.js"
import { validateReadExchange } from "../runner/read-wire.js"

// Check the intended fault, not just a coincidental refusal of malformed bytes.
const causes = {
  "overlong-count": /leb-shortest/,
  "overlong-seq": /leb-shortest/,
  "overlong-time": /leb-shortest/,
  "actor-order": /actor-order/,
  "wrong-head-index": /head index does not match hash/,
  "wrong-start": /start 3 must exceed ancestor maximum 3/,
  "missing-dependency": /missing or out-of-order dependency/,
  disconnected: /previous change of actor bb is not an ancestor/,
  "stale-head": /head-hash/,
  "bad-checksum": /chunk-checksum/,
  unowned: /unowned 2@aa/,
  time: /nonzero time/,
  suffix: /nonempty suffix/,
  noncanonical: /noncanonical change encoding/,
}

// Neither decoder receives the transaction recipe, its expected results or the other carrier.
// Check that independently constructed evidence can travel over both wire modes unchanged.
for (const { id, route, data, expected, observation, trace } of readVectors()) {
  test(`checkpoint evidence: ${id} via ${route}`, () => {
    const document = route === "document"
    const op = document ? "readDocument" : "readBatch"
    const reconstruct = document ? reconstructDocument : reconstructBatch
    if (expected !== "valid") {
      assert.throws(() => reconstruct(data), error => {
        assert.equal(error.kind, expected)
        assert.match(error.message, causes[id])
        for (const mode of [false, true]) {
          validateReadExchange({ op, data, trace: mode }, { error: error.message, kind: error.kind })
        }
        return true
      })
      return
    }
    const result = reconstruct(data)
    assert.deepEqual(result, { observation, trace })
    const roundTrip = value => JSON.parse(JSON.stringify(value))
    validateReadExchange({ op, data, trace: false }, { ok: roundTrip({ observation: result.observation }) })
    validateReadExchange({ op, data, trace: true }, { ok: roundTrip(result) })
    assert.deepEqual(roundTrip(result), result)
  })
}
