import Foundation

// JSONSerialization can strip a leading U+FEFF from individual strings on
// macOS. Decode the whole request with JSONDecoder, including nested values.
func decodeRequest(_ line: String) throws -> JSON {
    try JSONDecoder().decode([String: RequestValue].self, from: Data(line.utf8)).mapValues(\.value)
}

private struct RequestValue: Decodable {
    let value: Any

    init(from decoder: Decoder) throws {
        let item = try decoder.singleValueContainer()
        if item.decodeNil() {
            value = NSNull()
        } else if let string = try? item.decode(String.self) {
            value = string
        } else if let flag = try? item.decode(Bool.self) {
            value = flag
        } else if let number = try? item.decode(Int64.self) {
            // The adapter casts indices to several integer types via NSNumber.
            value = NSNumber(value: number)
        } else if let number = try? item.decode(UInt64.self) {
            value = NSNumber(value: number)
        } else if let number = try? item.decode(Double.self) {
            value = NSNumber(value: number)
        } else if let array = try? item.decode([RequestValue].self) {
            value = array.map(\.value)
        } else {
            value = try item.decode([String: RequestValue].self).mapValues(\.value)
        }
    }
}
