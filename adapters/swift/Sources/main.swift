import Automerge
import Foundation

func heads(_ field: Any?) throws -> Set<ChangeHash> {
    let hashes = try required(field as? [String], "Missing heads")
    return try required(Data(hex: hashes.joined()).heads(), "Invalid heads")
}

struct Adapter {
    private var docs: [String: Document] = [:]
    // The API cannot rebuild a cursor from its description, so keep each one for later requests.
    private var cursors: [String: Cursor] = [:]
    // What each document knows about each peer that it has connected to.
    private var sessions: [[String]: SyncState] = [:]

    mutating func request(_ r: JSON) throws -> Any {
        let op = try required(r["op"] as? String)
        if op == "hello" {
            return [
                "protocol": 2, "version": "0.7.2",
                "capabilities": [
                    "core@1", "list@1", "text@1", "list-text@1", "counter@1", "numeric64@1",
                    "binary@1", "changes@1", "queue@1", "history@1", "conflict-values@1",
                    "marks@1", "cursors@1", "list-cursors@1", "sync@1", "patches@1",
                    "incremental@1", "metadata@1",
                ],
            ] as JSON
        }
        if op == "reset" {
            docs.removeAll()
            cursors.removeAll()
            sessions.removeAll()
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
        let session = [name, r["peer"] as? String ?? ""]
        switch op {
        case "edit":
            for mutation in try required(r["do"] as? [[Any]]) { try doc.edit(mutation) }
            // Date rounds large times, and commitWith traps on one that rounds up past Int64.max.
            let time = try (r["time"] as? String).map { try required(Int64($0), "Invalid time") } ?? 0
            let date = Date(timeIntervalSince1970: Double(time))
            guard Int64(exactly: date.timeIntervalSince1970) == time else {
                throw Invalid("Date cannot hold this time")
            }
            doc.commitWith(message: r["message"] as? String, timestamp: date)
        case "merge":
            let other = try required(docs[from], "Missing source")
            if r["patches"] != nil { return try packed(doc.mergeWithPatches(other: other)) }
            try doc.merge(other: other)
        case "save": return doc.save().hex
        case "saveIncremental":
            let new = try r["since"].map { try doc.encodeChangesSince(heads: heads($0)) } ?? doc.encodeNewChanges()
            return new.isEmpty ? NSNull() : new.hex
        case "loadIncremental":
            let data = try Data(hex: required(r["data"] as? String))
            if r["patches"] != nil { return try packed(doc.applyEncodedChangesWithPatches(encoded: data)) }
            try doc.applyEncodedChanges(encoded: data)
        case "diff": return try packed(doc.difference(from: heads(r["before"]), to: heads(r["after"])))
        case "inspect":
            if let at = r["at"] { return try Observation.inspect(doc, at: heads(at)) }
            var observation = Observation(doc)
            return try observation.inspect()
        case "cursor":
            let at = try r["at"].map(heads)
            let obj = try doc.sequence(r["path"], at: at)
            // A position past the end makes a cursor that stays at the end.
            let index = r["index"] as? UInt64 ?? UInt64(Int64.max)
            let cursor = try at.map { try doc.cursor(obj: obj, position: index, heads: $0) }
                ?? doc.cursor(obj: obj, position: index)
            cursors[cursor.description] = cursor
            return cursor.description
        case "position":
            let at = try r["at"].map(heads)
            let obj = try doc.sequence(r["path"], at: at)
            let cursor = try required(cursors[r["cursor"] as? String ?? ""], "Unknown cursor")
            return try at.map { try doc.position(obj: obj, cursor: cursor, heads: $0) }
                ?? doc.position(obj: obj, cursor: cursor)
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
            if r["patches"] != nil { return try packed(doc.applyEncodedChangesWithPatches(encoded: batch)) }
            if !batch.isEmpty { try doc.applyEncodedChanges(encoded: batch) }
        case "connect":
            sessions[session] = try (r["state"] as? String).map { try SyncState(bytes: Data(hex: $0)) } ?? SyncState()
        case "saveSync": return try required(sessions[session], "Not connected").encode().hex
        case "send":
            let state = try required(sessions[session], "Not connected")
            return doc.generateSyncMessage(state: state)?.hex ?? NSNull()
        case "receive":
            let state = try required(sessions[session], "Not connected")
            let message = try Data(hex: required(r["data"] as? String))
            if r["patches"] != nil {
                return try packed(doc.receiveSyncMessageWithPatches(state: state, message: message))
            }
            try doc.receiveSyncMessage(state: state, message: message)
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
            (try? jsonBytes(response))
            ?? Data(#"{"error":"Could not encode response"}"#.utf8)
        bytes.append(10)
        FileHandle.standardOutput.write(bytes)
    }
}
