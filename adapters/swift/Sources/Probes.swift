import Automerge
import Foundation

// Direct API observations, kept separate from protocol results. In particular,
// seeing two distinct values doesn't establish their operation identities.
private func replica(_ byte: UInt8) throws -> Document {
    let doc = Document(textEncoding: .unicodeScalar)
    doc.actor = try required(ActorId(data: Data([byte])))
    return doc
}

private func integers(_ values: Set<Value>) throws -> [Int64] {
    try values.map {
        guard case .Scalar(.Int(let n)) = $0 else { throw Invalid("Expected an integer") }
        return n
    }.sorted()
}

private func conflictFixture(_ directory: URL, _ id: String) throws -> JSON {
    let file = directory.appendingPathComponent(id + ".json")
    let fixture = try required(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? JSON)
    let payload = try required(fixture["payload"] as? JSON)
    let whole = try Document(Data(hex: required(payload["document"] as? String)))
    let incremental = try replica(0xcc)
    for hex in try required(payload["changes"] as? [String]) {
        try incremental.applyEncodedChanges(encoded: Data(hex: hex))
    }

    var results: JSON = [:]
    for (mode, doc) in [("document", whole), ("changes", incremental)] {
        var frontier = doc.heads()
        if id == "historical-conflict" {
            let hash = try required(frontier.first)
            frontier = Set(try required(doc.change(hash: hash)).deps)
        }
        let current = try integers(doc.getAll(obj: .ROOT, key: "x"))
        let past = try integers(doc.getAllAt(obj: .ROOT, key: "x", heads: frontier))
        results[mode] = ["current": current, "atConflict": past]
    }
    return results
}

func probePublicAPI(fixtures: URL) throws -> Data {
    let a = try replica(0xaa)
    let b = try replica(0xbb)
    for doc in [a, b] {
        try doc.put(obj: .ROOT, key: "x", value: .Int(7))
        doc.commitWith(timestamp: Date(timeIntervalSince1970: 0))
    }
    try a.merge(other: b)

    let original = try replica(0xff)
    let before = try original.putObject(obj: .ROOT, key: "t", ty: .Text)
    try original.spliceText(obj: before, start: 0, delete: 0, value: "💡")
    let ms: Int64 = -905_182_979_877
    try original.put(
        obj: .ROOT, key: "time", value: .Timestamp(Date(timeIntervalSince1970: Double(ms) / 1000)))
    original.commitWith(timestamp: Date(timeIntervalSince1970: 0))
    let peer = try replica(0x01)
    try peer.put(obj: .ROOT, key: "other", value: .Boolean(true))
    peer.commitWith(timestamp: Date(timeIntervalSince1970: 0))
    try original.merge(other: peer)
    guard case .Object(let after, .Text) = try original.get(obj: .ROOT, key: "t"),
        case .Scalar(.Timestamp(let time)) = try original.get(obj: .ROOT, key: "time")
    else { throw Invalid("Expected a text object and timestamp") }

    let result: JSON = [
        "equalAssignments": [
            "heads": a.heads().count, "values": try integers(a.getAll(obj: .ROOT, key: "x")),
        ] as JSON,
        "conflict-reload": try conflictFixture(fixtures, "conflict-reload"),
        "historical-conflict": try conflictFixture(fixtures, "historical-conflict"),
        "objectAfterMerge": [
            "before": before.debugDescription, "after": after.debugDescription,
            "equal": before == after, "originalHandleText": try original.text(obj: before),
        ] as JSON,
        "rawDate": ["inputMs": ms, "returnedMs": Int64((time.timeIntervalSince1970 * 1000).rounded())],
        "loadedTextEncoding": String(describing: try Document(original.save()).textEncoding),
    ]
    return try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
}
