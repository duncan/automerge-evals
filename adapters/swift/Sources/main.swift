import Automerge
import Foundation

func heads(_ field: Any?) throws -> Set<ChangeHash> {
    let hashes = try required(field as? [String], "Missing heads")
    return try required(Data(hex: hashes.joined()).heads(), "Invalid heads")
}

struct Adapter {
    private var docs: [String: Document] = [:]

    mutating func request(_ r: JSON) throws -> Any {
        let op = try required(r["op"] as? String)
        if op == "hello" {
            return [
                "protocol": 2, "version": "0.7.2",
                "capabilities": [
                    "core@1", "list@1", "text@1", "list-text@1", "counter@1", "numeric64@1",
                    "binary@1", "changes@1", "queue@1", "history@1", "conflict-values@1",
                    "marks@1",
                ],
            ] as JSON
        }
        if op == "reset" {
            docs.removeAll()
            return NSNull()
        }
        let name = try required(r["doc"] as? String)
        let from = r["from"] as? String ?? ""
        if ["create", "load", "fork"].contains(op) {
            let bytes = try Data(hex: required(r["actor"] as? String))
            let actor = try required(ActorId(data: bytes), "Invalid actor")
            let doc: Document
            switch op {
            case "fork": doc = try required(docs[from], "Missing source").fork()
            case "load":
                let data = try Data(hex: required(r["data"] as? String))
                doc = try Document(data)
            default: doc = Document(textEncoding: .unicodeScalar)
            }
            doc.actor = actor
            docs[name] = doc
            return NSNull()
        }
        let doc = try required(docs[name], "Unknown document \(name)")
        switch op {
        case "edit":
            for mutation in try required(r["do"] as? [[Any]]) { try doc.edit(mutation) }
            doc.commitWith(timestamp: Date(timeIntervalSince1970: 0))
        case "merge": try doc.merge(other: required(docs[from], "Missing source"))
        case "save": return doc.save().hex
        case "inspect":
            let view = try r["at"].map { try doc.forkAt(heads: heads($0)) } ?? doc
            var observation = Observation(view)
            return try observation.inspect()
        case "changes":
            // The public suffix API returns one concatenated buffer. Keep individual
            // change boundaries by subtracting the history at the requested frontier.
            let since = try heads(r["since"])
            let previous = since.isEmpty ? Set<ChangeHash>() : Set(try doc.forkAt(heads: since).getHistory())
            return try doc.getHistory().filter { !previous.contains($0) }.map {
                try required(doc.change(hash: $0), "Missing change").bytes.hex
            }
        case "apply":
            var batch = Data()
            for bytes in try required(r["data"] as? [String]) {
                batch.append(try Data(hex: bytes))
            }
            if !batch.isEmpty { try doc.applyEncodedChanges(encoded: batch) }
        default: throw Invalid("Unknown operation \(op)")
        }
        return NSNull()
    }
}

if CommandLine.arguments.dropFirst().first == "--probe" {
    let directory = URL(fileURLWithPath: "fixtures", isDirectory: true)
    print(String(decoding: try probePublicAPI(fixtures: directory), as: UTF8.self))
    exit(0)
}

var adapter = Adapter()
while let line = readLine() {
    autoreleasepool {
        let response: JSON
        do {
            let message = try JSONSerialization.jsonObject(with: Data(line.utf8))
            response = ["ok": try adapter.request(required(message as? JSON))]
        } catch {
            response = ["error": String(describing: error)]
        }
        var bytes =
            (try? JSONSerialization.data(withJSONObject: response))
            ?? Data(#"{"error":"Could not encode response"}"#.utf8)
        bytes.append(10)
        FileHandle.standardOutput.write(bytes)
    }
}
