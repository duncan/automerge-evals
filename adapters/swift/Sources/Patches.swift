import Automerge
import Foundation

extension Prop {
    var json: Any {
        switch self {
        case .Key(let key): return key
        case .Index(let i): return i
        }
    }
}

extension Value {
    // A new object starts empty. Later patches fill it.
    func patched() throws -> JSON {
        switch self {
        case .Object(_, .List): return ["list": [Any]()]
        case .Object(_, .Map): return ["map": JSON()]
        case .Object(_, .Text): return ["text": ""]
        case .Scalar(let scalar): return try scalar.tagged()
        }
    }
}

// Positions count Unicode scalars, the unit of every document that this adapter opens.
func packed(_ patches: [Patch]) throws -> JSON {
    var out: [[Any]] = []
    for patch in patches {
        let path = patch.path.map(\.prop.json)
        switch patch.action {
        case .Put(_, let prop, let value): out.append(["put", path + [prop.json], try value.patched()])
        case .Insert(_, let index, let values):
            out.append(["insert", path + [index], try values.map { try $0.patched() }])
        case .SpliceText(_, let index, let value, let marks):
            out.append(["splice", path, index, value, try marks.mapValues { try $0.patched() }])
        case .Increment(_, let prop, let delta): out.append(["inc", path + [prop.json], String(delta)])
        case .DeleteMap(_, let key): out.append(["del", path + [key]])
        case .DeleteSeq(let gone): out.append(["del", path + [gone.index], gone.length])
        case .Marks(_, let marks):
            let marks = try marks.map { mark -> JSON in
                ["name": mark.name, "start": mark.start, "end": mark.end, "value": try mark.value.tagged()]
            }
            out.append(["mark", path, marks])
        case .Conflict: break
        }
    }
    return ["unit": "scalar", "patches": out]
}
