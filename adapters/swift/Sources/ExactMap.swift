import Foundation

// Swift String equality folds canonically equivalent spellings. Only protocol
// fields (fixed names, hashes, etc.) can safely use a String-keyed dictionary.
struct ExactMap {
    fileprivate var entries: [Data: Any] = [:]

    subscript(key: String) -> Any? {
        get { entries[Data(key.utf8)] }
        set { entries[Data(key.utf8)] = newValue }
    }

    var isEmpty: Bool { entries.isEmpty }
}

// Emit map entries directly, never bridging their keys through NSDictionary.
// Sort by bytes so historical reads and conflict comparisons are order-independent.
// Foundation still handles all string escaping and primitive JSON values.
func jsonBytes(_ value: Any) throws -> Data {
    var bytes = Data()
    func append(_ value: Any) throws {
        switch value {
        case let map as ExactMap:
            bytes.append(0x7b) // {
            for (i, key) in map.entries.keys.sorted(by: { $0.lexicographicallyPrecedes($1) }).enumerated() {
                if i > 0 { bytes.append(0x2c) }
                try append(String(decoding: key, as: UTF8.self))
                bytes.append(0x3a)
                try append(map.entries[key]!)
            }
            bytes.append(0x7d) // }
        case let fields as JSON:
            var map = ExactMap()
            for (key, item) in fields { map[key] = item }
            try append(map)
        case let items as [Any]:
            bytes.append(0x5b) // [
            for (i, item) in items.enumerated() {
                if i > 0 { bytes.append(0x2c) }
                try append(item)
            }
            bytes.append(0x5d) // ]
        default:
            bytes.append(try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]))
        }
    }
    try append(value)
    return bytes
}
