import Automerge
import Foundation

// Swift 0.7.2 publishes the serialized ExId only in ObjId.debugDescription.
// Validate the v0 layout and fail closed if either representation changes.
// See rust/automerge/src/exid.rs, ExId::to_bytes in core 0.7.2.
extension ObjId {
    func portableID() throws -> String {
        let description = debugDescription
        guard description.hasPrefix("ObjId("), description.hasSuffix(")") else {
            throw Invalid("Unknown Swift ObjId format")
        }
        let bytes = try Data(hex: String(description.dropFirst(6).dropLast()))
        guard bytes.first == 0x10 else { throw Invalid("Unsupported object ID tag") }
        var rest = bytes.dropFirst()
        func unsigned() throws -> UInt64 {
            var value: UInt64 = 0
            for shift in stride(from: 0, through: 63, by: 7) {
                guard let byte = rest.popFirst(), shift < 63 || byte <= 1 else {
                    throw Invalid("Invalid object ID integer")
                }
                value |= UInt64(byte & 0x7f) << shift
                if byte < 128 { return value }
            }
            throw Invalid("Overflow in object ID")
        }
        let size = try unsigned()
        guard size > 0, size <= rest.count else { throw Invalid("Invalid actor length") }
        let actor = rest.prefix(Int(size)).hex
        rest = rest.dropFirst(Int(size))
        _ = try unsigned()  // Actor table index is a local lookup hint.
        let counter = try unsigned()
        guard counter > 0, rest.isEmpty else { throw Invalid("Invalid object ID") }
        return "\(counter)@\(actor)"
    }
}

struct Observation {
    let doc: Document
    private var objects: [String: String] = [:]

    init(_ doc: Document) { self.doc = doc }

    mutating func inspect() throws -> JSON {
        let state = try map(.ROOT, "")
        var graph: [String: [String]] = [:]
        for hash in doc.getHistory() {
            let change = try required(doc.change(hash: hash), "Missing change")
            graph[hash.debugDescription] = change.deps.map(\.debugDescription).sorted()
        }
        // getAll returns Set<Value> without scalar operation IDs. Protocol v1
        // excludes conflicts@1 cases for this adapter before sending requests.
        return [
            "state": state, "objects": objects, "conflicts": JSON(),
            "graph": graph, "heads": doc.heads().map(\.debugDescription).sorted(),
        ]
    }

    private mutating func map(_ obj: ObjId, _ path: String) throws -> JSON {
        var result: JSON = [:]
        for key in doc.keys(obj: obj) {
            let name = key.replacingOccurrences(of: "~", with: "~0").replacingOccurrences(of: "/", with: "~1")
            guard result[key] == nil else { throw Invalid("Canonically equivalent map keys") }
            result[key] = try pack(doc.read(obj, .Key(key)), path + "/" + name)
        }
        return result
    }

    private mutating func pack(_ value: Value, _ path: String) throws -> JSON {
        switch value {
        case .Scalar(let scalar): return try scalar.tagged()
        case .Object(let id, let kind):
            objects[path] = try id.portableID()
            switch kind {
            case .Text: return ["text": try doc.text(obj: id)]
            case .Map: return ["map": try map(id, path)]
            case .List:
                var list: [JSON] = []
                for i in 0..<doc.length(obj: id) {
                    list.append(try pack(doc.read(id, .Index(i)), path + "/" + String(i)))
                }
                return ["list": list]
            }
        }
    }
}
