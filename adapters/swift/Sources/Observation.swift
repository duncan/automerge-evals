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
    // Read the document as it was at these heads, or as it is now.
    let at: Set<ChangeHash>?
    private var objects = ExactMap()
    private var conflictValues = ExactMap()
    private var marks = ExactMap()

    init(_ doc: Document, at: Set<ChangeHash>? = nil) {
        self.doc = doc
        self.at = at
    }

    // A past version can be copied, or read directly from the document as it is now.
    static func inspect(_ doc: Document, at heads: Set<ChangeHash>) throws -> JSON {
        var copied = Observation(try doc.forkAt(heads: heads))
        var direct = Observation(doc, at: heads)
        let copy = try copied.inspect()
        let read = try direct.inspect()
        for part in ["state", "objects", "conflictValues", "marks"] {
            let (a, b) = (read[part] ?? JSON(), copy[part] ?? JSON())
            guard try jsonBytes(a) == jsonBytes(b) else {
                throw Invalid("read \(part) at heads as \(a), but forkAt has \(b)")
            }
        }
        return copy
    }

    private func item(_ obj: ObjId, _ prop: Prop) throws -> Value {
        guard let at else { return try doc.read(obj, prop) }
        let found: Value?
        switch prop {
        case .Key(let key): found = try doc.getAt(obj: obj, key: key, heads: at)
        case .Index(let index): found = try doc.getAt(obj: obj, index: index, heads: at)
        }
        return try required(found, "Missing value")
    }

    mutating func inspect() throws -> JSON {
        let state = try map(.ROOT, "", visible: true)
        var graph: [String: [String]] = [:]
        var actors: [String: String] = [:]
        var metadata: [String: JSON] = [:]
        for hash in doc.getHistory() {
            let change = try required(doc.change(hash: hash), "Missing change")
            graph[hash.debugDescription] = change.deps.map(\.debugDescription).sorted()
            actors[hash.debugDescription] = change.actorId.description.lowercased()
            let time = try required(Int64(exactly: change.timestamp.timeIntervalSince1970), "Inexact time")
            var about: JSON = ["time": String(time)]
            if let message = change.message { about["message"] = message }
            metadata[hash.debugDescription] = about
        }
        // getAll returns Set<Value> without scalar operation IDs. Report distinct
        // candidate values via conflictValues while leaving conflicts@1 omitted.
        var out: JSON = [
            "state": state, "objects": objects, "conflicts": JSON(), "marks": marks,
            "graph": graph, "actors": actors, "metadata": metadata, "heads": doc.heads().map(\.debugDescription).sorted(),
        ]
        if !conflictValues.isEmpty { out["conflictValues"] = conflictValues }
        return out
    }

    private mutating func recordConflicts(_ all: Set<Value>, at ptr: String) throws {
        guard all.count > 1 else { return }
        // Key by raw UTF-8 JSON bytes (not Swift String) so the adapter never collapses
        // canonically equivalent Unicode strings. Note: upstream automerge-swift 0.7.2's
        // Set<Value> already uses Swift String equality before returning from getAll.
        var byKey: [Data: JSON] = [:]
        for candidate in all {
            let packed = try pack(candidate, ptr, visible: false)
            byKey[try jsonBytes(packed)] = packed
        }
        if byKey.count > 1 {
            conflictValues[ptr] = byKey.keys
                .sorted { $0.lexicographicallyPrecedes($1) }
                .compactMap { byKey[$0] }
        }
    }

    private mutating func map(_ obj: ObjId, _ path: String, visible: Bool) throws -> ExactMap {
        var result = ExactMap()
        for key in at.map({ doc.keysAt(obj: obj, heads: $0) }) ?? doc.keys(obj: obj) {
            let name = key.replacingOccurrences(of: "~", with: "~0").replacingOccurrences(of: "/", with: "~1")
            let ptr = path + "/" + name
            guard result[key] == nil else { throw Invalid("Duplicate map key") }
            if visible {
                let all = try at.map { try doc.getAllAt(obj: obj, key: key, heads: $0) } ?? doc.getAll(obj: obj, key: key)
                try recordConflicts(all, at: ptr)
            }
            result[key] = try pack(item(obj, .Key(key)), ptr, visible: visible)
        }
        return result
    }

    private mutating func pack(_ value: Value, _ path: String, visible: Bool) throws -> JSON {
        switch value {
        case .Scalar(let scalar): return try scalar.tagged()
        case .Object(let id, let kind):
            if visible { objects[path] = try id.portableID() }
            switch kind {
            case .Text:
                if visible {
                    let current = try at.map { try doc.marksAt(obj: id, heads: $0) } ?? doc.marks(obj: id)
                    let found = try current.map { mark -> JSON in
                        ["name": mark.name, "start": mark.start, "end": mark.end, "value": try mark.value.tagged()]
                    }
                    if !found.isEmpty { marks[path] = found }
                }
                return ["text": try at.map { try doc.textAt(obj: id, heads: $0) } ?? doc.text(obj: id)]
            case .Map: return ["map": try map(id, path, visible: visible)]
            case .List:
                var list: [JSON] = []
                for i in 0..<(at.map { doc.lengthAt(obj: id, heads: $0) } ?? doc.length(obj: id)) {
                    let ptr = path + "/" + String(i)
                    if visible {
                        let all = try at.map { try doc.getAllAt(obj: id, index: i, heads: $0) } ?? doc.getAll(obj: id, index: i)
                        try recordConflicts(all, at: ptr)
                    }
                    list.append(try pack(item(id, .Index(i)), ptr, visible: visible))
                }
                return ["list": list]
            }
        }
    }
}
