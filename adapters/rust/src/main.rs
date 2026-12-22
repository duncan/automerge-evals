use automerge::{
    transaction::{CommitOptions, Transactable},
    ActorId, AutoCommit, Change, ChangeHash, ObjId, ObjType, Prop, ReadDoc, ScalarValue as S,
    Value, ROOT,
};
use serde_json::{json, Value as J};
use std::{
    collections::HashMap,
    io::{self, BufRead},
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn string(j: &J) -> Result<&str> {
    j.as_str().ok_or("expected string".into())
}
fn number(j: &J) -> Result<usize> {
    Ok(j.as_u64().ok_or("expected index")?.try_into()?)
}
fn array(j: &J) -> Result<&Vec<J>> {
    j.as_array().ok_or("expected array".into())
}
fn prop(j: &J) -> Result<Prop> {
    Ok(if let Some(k) = j.as_str() {
        k.into()
    } else {
        number(j)?.into()
    })
}
fn heads(j: &J) -> Result<Vec<ChangeHash>> {
    array(j)?.iter().map(|h| Ok(string(h)?.parse()?)).collect()
}
fn scalar(key: &str, v: &J) -> Result<S> {
    Ok(match key {
        "null" => S::Null,
        "bool" => S::Boolean(v.as_bool().ok_or("expected boolean")?),
        "str" => S::Str(string(v)?.into()),
        "bytes" => S::Bytes(hex::decode(string(v)?)?),
        "int" => S::Int(string(v)?.parse()?),
        "uint" => S::Uint(string(v)?.parse()?),
        "f64" => S::F64(f64::from_bits(u64::from_str_radix(string(v)?, 16)?)),
        "counter" => S::Counter(string(v)?.parse::<i64>()?.into()),
        "time" => S::Timestamp(string(v)?.parse()?),
        _ => return Err("unsupported scalar".into()),
    })
}
fn mutate(d: &mut AutoCommit, m: &J) -> Result<()> {
    let (last, path) = array(&m[1])?.split_last().ok_or("empty path")?;
    let mut obj = ROOT;
    for key in path {
        obj = d.get(&obj, prop(key)?)?.ok_or("missing path")?.1;
    }
    let p = prop(last)?;
    let op = string(&m[0])?;
    match op {
        "put" | "insert" => {
            let (tag, v) = m[2]
                .as_object()
                .and_then(|o| o.iter().next())
                .ok_or("expected value")?;
            let ty = match tag.as_str() {
                "map" => Some(ObjType::Map),
                "list" => Some(ObjType::List),
                "text" => Some(ObjType::Text),
                _ => None,
            };
            if let Some(t) = ty {
                let id = if op == "insert" {
                    d.insert_object(obj, number(last)?, t)?
                } else {
                    d.put_object(obj, p, t)?
                };
                if t == ObjType::Text && !string(v)?.is_empty() {
                    d.splice_text(id, 0, 0, string(v)?)?;
                }
            } else if op == "insert" {
                d.insert(obj, number(last)?, scalar(tag, v)?)?
            } else {
                d.put(obj, p, scalar(tag, v)?)?
            }
        }
        "del" => d.delete(obj, p)?,
        "inc" => d.increment(obj, p, string(&m[2])?.parse()?)?,
        "splice" => {
            let id = d.get(obj, p)?.ok_or("missing text")?.1;
            d.splice_text(
                id,
                number(&m[2])?,
                number(&m[3])?.try_into()?,
                string(&m[4])?,
            )?;
        }
        _ => return Err("unknown mutation".into()),
    }
    Ok(())
}
struct Observation<'a> {
    doc: &'a AutoCommit,
    objects: J,
    conflicts: J,
}
impl Observation<'_> {
    fn value(&mut self, v: Value<'_>, id: ObjId, path: &str, visible: bool) -> Result<J> {
        if let Value::Scalar(s) = v {
            return Ok(match s.as_ref() {
                S::Null => json!({"null":null}),
                S::Boolean(b) => json!({"bool":b}),
                S::Int(i) => json!({"int":i.to_string()}),
                S::Uint(i) => json!({"uint":i.to_string()}),
                S::F64(f) => json!({"f64":format!("{:016x}",f.to_bits())}),
                S::Timestamp(t) => json!({"time":t.to_string()}),
                S::Counter(c) => json!({"counter":i64::from(c).to_string()}),
                S::Bytes(b) => json!({"bytes":hex::encode(b)}),
                S::Str(t) => json!({"str":t.as_str()}),
                S::Unknown { .. } => return Err("unsupported scalar type".into()),
            });
        }
        if visible && !path.is_empty() {
            self.objects[path] = json!(id.to_string());
        }
        let doc = self.doc;
        let list = v == Value::Object(ObjType::List);
        if v == Value::Object(ObjType::Text) {
            return Ok(json!({"text":doc.text(id)?}));
        }
        let keys: Vec<Prop> = if list {
            (0..doc.length(&id)).map(Prop::from).collect()
        } else {
            doc.keys(&id).map(Prop::from).collect()
        };
        let mut out = if list { json!([]) } else { json!({}) };
        for key in keys {
            let name = key.to_string();
            let ptr = format!("{}/{}", path, name.replace('~', "~0").replace('/', "~1"));
            let (val, child) = doc.get(&id, key.clone())?.ok_or("missing child")?;
            let item = self.value(val, child, &ptr, visible)?;
            if list {
                out.as_array_mut().unwrap().push(item)
            } else {
                out[&name] = item;
            }
            if visible {
                let all = doc.get_all(&id, key)?;
                if all.len() > 1 {
                    for (val, op) in all {
                        self.conflicts[&ptr][op.to_string()] =
                            self.value(val, op.clone(), &ptr, false)?;
                    }
                }
            }
        }
        Ok(if list {
            json!({"list":out})
        } else {
            json!({"map":out})
        })
    }
}
fn hashes(h: &[ChangeHash]) -> Vec<String> {
    let mut out: Vec<_> = h.iter().map(ToString::to_string).collect();
    out.sort();
    out
}
fn inspect(d: &mut AutoCommit) -> Result<J> {
    let mut graph = json!({});
    for change in d.get_changes(&[]) {
        graph[change.hash().to_string()] = json!(hashes(change.deps()));
    }
    let tips = hashes(&d.get_heads());
    let mut obs = Observation {
        doc: d,
        objects: json!({}),
        conflicts: json!({}),
    };
    let root = obs.value(Value::Object(ObjType::Map), ROOT, "", true)?;
    Ok(
        json!({"state":root["map"],"objects":obs.objects,"conflicts":obs.conflicts,"heads":tips,"graph":graph}),
    )
}

// Pin actor IDs for reproducible unattested test histories.
#[allow(deprecated)]
fn request(docs: &mut HashMap<String, AutoCommit>, r: J) -> Result<J> {
    let op = string(&r["op"])?;
    if op == "hello" {
        return Ok(json!({
            "protocol": 1,
            "version": env!("CARGO_PKG_VERSION"),
            "capabilities": [
                "core@1", "list@1", "text@1", "counter@1", "binary@1", "changes@1",
                "history@1", "conflicts@1", "conflict-values@1", "queue@1", "numeric64@1",
                "list-text@1"
            ]
        }));
    }
    if op == "reset" {
        docs.clear();
        return Ok(J::Null);
    }
    let name = string(&r["doc"])?;
    if matches!(op, "create" | "fork" | "load") {
        let doc = match op {
            "create" => AutoCommit::new(),
            "fork" => docs
                .get_mut(string(&r["from"])?)
                .ok_or("missing source")?
                .fork(),
            _ => AutoCommit::load(&hex::decode(string(&r["data"])?)?)?,
        };
        let doc = doc.with_actor(ActorId::from(hex::decode(string(&r["actor"])?)?));
        #[cfg(not(feature = "infallible-actor"))]
        let doc = doc?;
        docs.insert(name.into(), doc);
        return Ok(J::Null);
    }
    let mut doc = docs.remove(name).ok_or("missing document")?;
    let out = (|| -> Result<J> {
        Ok(match op {
            "edit" => {
                for m in array(&r["do"])? {
                    if let Err(e) = mutate(&mut doc, m) {
                        doc.rollback();
                        return Err(e);
                    }
                }
                doc.commit_with(CommitOptions::default().with_time(0));
                J::Null
            }
            "merge" => {
                doc.merge(docs.get_mut(string(&r["from"])?).ok_or("missing source")?)?;
                J::Null
            }
            "inspect" => {
                if r["at"].is_null() {
                    inspect(&mut doc)?
                } else {
                    inspect(&mut doc.fork_at(&heads(&r["at"])?)?)?
                }
            }
            "save" => json!(hex::encode(doc.save())),
            "changes" => json!(doc
                .get_changes(&heads(&r["since"])?)
                .iter()
                .map(|c| hex::encode(c.raw_bytes()))
                .collect::<Vec<_>>()),
            "apply" => {
                let changes = array(&r["data"])?
                    .iter()
                    .map(|b| Ok(Change::from_bytes(hex::decode(string(b)?)?)?))
                    .collect::<Result<Vec<_>>>()?;
                doc.apply_changes(changes)?;
                J::Null
            }
            _ => return Err("unknown operation".into()),
        })
    })();
    docs.insert(name.into(), doc);
    out
}
fn main() {
    let mut docs = HashMap::new();
    for line in io::stdin()
        .lock()
        .lines()
        .map_while(std::result::Result::ok)
    {
        let reply = match request(&mut docs, serde_json::from_str(&line).unwrap_or(J::Null)) {
            Ok(v) => json!({"ok":v}),
            Err(e) => json!({"error":e.to_string()}),
        };
        println!("{reply}");
    }
}
