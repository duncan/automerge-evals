use automerge::{
    hydrate,
    marks::{ExpandMark, Mark, UpdateSpansConfig},
    sync::{Message, State, SyncDoc},
    transaction::{CommitOptions, Transactable},
    ActorId, Author, AutoCommit, Automerge, Change, ChangeHash, Cursor, CursorPosition,
    LoadOptions, MoveCursor, ObjId, ObjType, OnPartialLoad, Patch, PatchAction, Prop, ReadDoc,
    ScalarValue as S, Span, TextEncoding, Value, ROOT,
};
use serde_json::{json, Value as J};
use std::{
    collections::HashMap,
    io::{self, BufRead},
    sync::Arc,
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
fn tagged(s: &S) -> Result<J> {
    Ok(match s {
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
    })
}
fn entry(j: &J) -> Result<(&String, &J)> {
    let entry = j.as_object().and_then(|o| o.iter().next());
    entry.ok_or("expected value".into())
}
fn object(j: &J) -> Result<&serde_json::Map<String, J>> {
    j.as_object().ok_or("expected object".into())
}
fn expand(j: &J) -> Result<ExpandMark> {
    Ok(match string(j)? {
        "before" => ExpandMark::Before,
        "after" => ExpandMark::After,
        "both" => ExpandMark::Both,
        "none" => ExpandMark::None,
        _ => return Err("unknown expand".into()),
    })
}
// The contents of a block, which can nest.
fn content(j: &J) -> Result<hydrate::Value> {
    let (tag, v) = entry(j)?;
    Ok(match tag.as_str() {
        "map" => hydrate::Value::Map(block(v)?),
        "list" => array(v)?
            .iter()
            .map(content)
            .collect::<Result<Vec<_>>>()?
            .into(),
        "text" => hydrate::Value::Text(hydrate::Text::new(
            TextEncoding::UnicodeCodePoint,
            string(v)?,
        )),
        _ => scalar(tag, v)?.into(),
    })
}
fn block(j: &J) -> Result<hydrate::Map> {
    let entries = object(j)?.iter();
    let entries = entries.map(|(k, v)| Ok((k.clone(), content(v)?)));
    Ok(entries.collect::<Result<HashMap<_, _>>>()?.into())
}
fn packed(v: &hydrate::Value) -> Result<J> {
    Ok(match v {
        hydrate::Value::Scalar(s) => tagged(s)?,
        hydrate::Value::Map(m) => json!({"map":packed_map(m)?}),
        hydrate::Value::List(l) => {
            json!({"list":l.iter().map(|x| packed(&x.value)).collect::<Result<Vec<_>>>()?})
        }
        hydrate::Value::Text(t) => json!({"text":String::from(t)}),
    })
}
fn packed_map(m: &hydrate::Map) -> Result<J> {
    let entries = m.iter().map(|(k, v)| Ok((k.clone(), packed(&v.value)?)));
    Ok(J::Object(entries.collect::<Result<_>>()?))
}
fn span(j: &J) -> Result<Span> {
    if !j["block"].is_null() {
        return Ok(Span::Block(block(&j["block"])?));
    }
    let mut marks = Vec::new();
    if !j["marks"].is_null() {
        for (name, value) in object(&j["marks"])? {
            let (tag, v) = entry(value)?;
            marks.push((name.clone(), scalar(tag, v)?));
        }
    }
    Ok(Span::Text {
        text: string(&j["text"])?.into(),
        marks: (!marks.is_empty()).then(|| Arc::new(marks.into_iter().collect())),
    })
}
fn packed_span(s: &Span) -> Result<J> {
    Ok(match s {
        Span::Block(b) => json!({"block":packed_map(b)?}),
        Span::Text { text, marks } => {
            let mut out = json!({"text":text});
            for (name, value) in marks.iter().flat_map(|m| m.iter()) {
                out["marks"][name] = tagged(value)?;
            }
            out
        }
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
            let (tag, v) = entry(&m[2])?;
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
        "mark" | "unmark" | "splitBlock" | "replaceBlock" | "joinBlock" | "updateSpans" => {
            let id = d.get(obj, p)?.ok_or("missing text")?.1;
            match op {
                "mark" => {
                    let (tag, v) = entry(&m[5])?;
                    let (start, end) = (number(&m[2])?, number(&m[3])?);
                    let mark = Mark::new(string(&m[4])?.into(), scalar(tag, v)?, start, end);
                    d.mark(id, mark, expand(&m[6])?)?
                }
                "unmark" => d.unmark(
                    id,
                    string(&m[4])?,
                    number(&m[2])?,
                    number(&m[3])?,
                    expand(&m[5])?,
                )?,
                "splitBlock" | "replaceBlock" => {
                    let index = number(&m[2])?;
                    let marker = if op == "splitBlock" {
                        d.split_block(id, index)?
                    } else {
                        d.replace_block(id, index)?
                    };
                    d.update_object(marker, &hydrate::Value::Map(block(&m[3])?))?
                }
                "joinBlock" => d.join_block(id, number(&m[2])?)?,
                _ => {
                    let mut config =
                        UpdateSpansConfig::default().with_default_expand(expand(&m[3]["default"])?);
                    if !m[3]["marks"].is_null() {
                        for (name, e) in object(&m[3]["marks"])? {
                            config = config.with_mark_expand(name, expand(e)?);
                        }
                    }
                    let spans = array(&m[2])?.iter().map(span).collect::<Result<Vec<_>>>()?;
                    d.update_spans(id, config, spans)?
                }
            }
        }
        _ => return Err("unknown mutation".into()),
    }
    Ok(())
}
// Calls the first method, or the second one with the heads when there are any.
macro_rules! read {
    ($from:ident, $now:ident, $then:ident, $($arg:expr),*) => {
        match &$from.at {
            Some(at) => $from.doc.$then($($arg,)* at),
            None => $from.doc.$now($($arg),*),
        }
    };
}
struct Observation<'a> {
    doc: &'a AutoCommit,
    at: Option<Vec<ChangeHash>>,
    objects: J,
    conflicts: J,
    marks: J,
    spans: J,
}
impl Observation<'_> {
    fn rich_text(&mut self, id: &ObjId, path: &str) -> Result<()> {
        let marks = read!(self, marks, marks_at, id)?;
        let marks = marks.iter().map(|m| {
            Ok(json!({"name":m.name(),"start":m.start,"end":m.end,"value":tagged(m.value())?}))
        });
        let marks = marks.collect::<Result<Vec<_>>>()?;
        if !marks.is_empty() {
            self.marks[path] = json!(marks);
        }
        let spans = read!(self, spans, spans_at, id)?.map(|s| packed_span(&s));
        let spans = spans.collect::<Result<Vec<_>>>()?;
        if !spans.is_empty() {
            self.spans[path] = json!(spans);
        }
        Ok(())
    }
    fn value(&mut self, v: Value<'_>, id: ObjId, path: &str, visible: bool) -> Result<J> {
        if let Value::Scalar(s) = v {
            return tagged(s.as_ref());
        }
        if visible && !path.is_empty() {
            self.objects[path] = json!(id.to_string());
        }
        let list = v == Value::Object(ObjType::List);
        if v == Value::Object(ObjType::Text) {
            if visible {
                self.rich_text(&id, path)?;
            }
            return Ok(json!({"text":read!(self, text, text_at, id)?}));
        }
        let keys: Vec<Prop> = if list {
            (0..read!(self, length, length_at, &id))
                .map(Prop::from)
                .collect()
        } else {
            read!(self, keys, keys_at, &id).map(Prop::from).collect()
        };
        let mut out = if list { json!([]) } else { json!({}) };
        for key in keys {
            let name = key.to_string();
            let ptr = format!("{}/{}", path, name.replace('~', "~0").replace('/', "~1"));
            let (val, child) =
                read!(self, get, get_at, &id, key.clone())?.ok_or("missing child")?;
            let item = self.value(val, child, &ptr, visible)?;
            if list {
                out.as_array_mut().unwrap().push(item)
            } else {
                out[&name] = item;
            }
            if visible {
                let all = read!(self, get_all, get_all_at, &id, key)?;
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
// Everything that can be read at past heads, or now.
fn observe(doc: &AutoCommit, at: Option<Vec<ChangeHash>>) -> Result<J> {
    let mut obs = Observation {
        doc,
        at,
        objects: json!({}),
        conflicts: json!({}),
        marks: json!({}),
        spans: json!({}),
    };
    let root = obs.value(Value::Object(ObjType::Map), ROOT, "", true)?;
    Ok(json!({
        "state": root["map"],
        "objects": obs.objects,
        "conflicts": obs.conflicts,
        "marks": obs.marks,
        "spans": obs.spans,
    }))
}
fn inspect(d: &mut AutoCommit) -> Result<J> {
    let mut graph = json!({});
    let mut actors = json!({});
    let mut metadata = json!({});
    for change in d.get_changes(&[]) {
        let hash = change.hash().to_string();
        graph[&hash] = json!(hashes(change.deps()));
        actors[&hash] = json!(change.actor_id().to_hex_string());
        let mut about = json!({"time":change.timestamp().to_string()});
        if let Some(message) = change.message() {
            about["message"] = json!(message);
        }
        // Only the first change of an actor holds its author, so ask the document.
        if let Some(author) = d.get_author_for_actor(change.actor_id()) {
            about["author"] = json!(author.to_hex_string());
        }
        metadata[&hash] = about;
    }
    let mut out = observe(d, None)?;
    out["heads"] = json!(hashes(&d.get_heads()));
    out["graph"] = graph;
    out["actors"] = actors;
    out["metadata"] = metadata;
    Ok(out)
}
// A past version can be copied, or read directly from the document as it is now, item by item or whole.
fn inspect_at(d: &mut AutoCommit, at: Vec<ChangeHash>) -> Result<J> {
    let copy = inspect(&mut d.fork_at(&at)?)?;
    // Only 0.13.0 has a type of its own for versions.
    #[allow(clippy::useless_conversion)]
    let whole = packed(&d.hydrate(&ROOT, Some(at[..].into()))?)?;
    if whole["map"] != copy["state"] {
        let copied = &copy["state"];
        return Err(format!("hydrated at heads as {whole}, but fork_at has {copied}").into());
    }
    let direct = observe(d, Some(at))?;
    for (part, value) in object(&direct)? {
        if *value != copy[part] {
            let copied = &copy[part];
            return Err(
                format!("read {part} at heads as {value}, but fork_at has {copied}").into(),
            );
        }
    }
    Ok(copy)
}

fn key(p: &Prop) -> J {
    match p {
        Prop::Map(k) => json!(k),
        Prop::Seq(i) => json!(i),
    }
}
// A new object starts empty. Later patches fill it.
fn put_value(v: &Value<'_>) -> Result<J> {
    Ok(match v {
        Value::Object(ObjType::List) => json!({"list":[]}),
        Value::Object(ObjType::Text) => json!({"text":""}),
        Value::Object(_) => json!({"map":{}}),
        Value::Scalar(s) => tagged(s.as_ref())?,
    })
}
fn packed_patches(unit: &str, patches: Vec<Patch>) -> Result<J> {
    let mut out = Vec::new();
    for patch in patches {
        let path: Vec<J> = patch.path.iter().map(|(_, p)| key(p)).collect();
        let to = |last: J| [path.clone(), vec![last]].concat();
        out.push(match &patch.action {
            PatchAction::PutMap { key, value, .. } => {
                json!(["put", to(json!(key)), put_value(&value.0)?])
            }
            PatchAction::PutSeq { index, value, .. } => {
                json!(["put", to(json!(index)), put_value(&value.0)?])
            }
            PatchAction::Insert { index, values } => {
                let values = values.iter().map(|v| put_value(&v.0));
                json!(["insert", to(json!(index)), values.collect::<Result<Vec<_>>>()?])
            }
            PatchAction::SpliceText {
                index,
                value,
                marks,
            } => {
                let mut active = json!({});
                for (name, value) in marks.iter().flat_map(|m| m.iter()) {
                    active[name] = tagged(value)?;
                }
                json!(["splice", path, index, value.make_string(), active])
            }
            PatchAction::Increment { prop, value } => {
                json!(["inc", to(key(prop)), value.to_string()])
            }
            PatchAction::DeleteMap { key } => json!(["del", to(json!(key))]),
            PatchAction::DeleteSeq { index, length } => json!(["del", to(json!(index)), length]),
            PatchAction::Mark { marks } => {
                let marks = marks.iter().map(|m| {
                    Ok(json!({"name":m.name(),"start":m.start,"end":m.end,"value":tagged(m.value())?}))
                });
                json!(["mark", path, marks.collect::<Result<Vec<_>>>()?])
            }
            PatchAction::Conflict { .. } => continue,
        });
    }
    Ok(json!({"unit":unit,"patches":out}))
}
fn saved(bytes: &[u8]) -> J {
    json!((!bytes.is_empty()).then(|| hex::encode(bytes)))
}

// Reads that follow a path to a list or text and anchor to its elements.
struct Sequence<'a> {
    doc: &'a AutoCommit,
    obj: ObjId,
    at: Option<Vec<ChangeHash>>,
}
impl<'a> Sequence<'a> {
    fn open(doc: &'a AutoCommit, r: &J) -> Result<Self> {
        let at = (!r["at"].is_null()).then(|| heads(&r["at"])).transpose()?;
        let mut found = Self { doc, obj: ROOT, at };
        for key in array(&r["path"])? {
            found.obj = found.get(prop(key)?)?.ok_or("missing path")?;
        }
        Ok(found)
    }
    fn get(&self, p: Prop) -> Result<Option<ObjId>> {
        let found = read!(self, get, get_at, &self.obj, p)?;
        Ok(found.map(|(_, id)| id))
    }
    // Core has no lookup by element ID, so list them all. Each takes one position.
    fn elements(&self) -> Result<Vec<String>> {
        let length = read!(self, length, length_at, &self.obj);
        let ids =
            (0..length).map(|i| Ok(self.get(i.into())?.ok_or("missing element")?.to_string()));
        ids.collect()
    }
    fn cursor(&self, r: &J) -> Result<J> {
        let position = match r["index"].as_str() {
            Some("start") => CursorPosition::Start,
            Some(_) => CursorPosition::End,
            None => CursorPosition::Index(number(&r["index"])?),
        };
        // Only 0.13.0 has a type of its own for versions.
        #[allow(clippy::useless_conversion)]
        let at = self.at.as_deref().map(Into::into);
        let cursor = match r["move"].as_str() {
            Some("before") => {
                self.doc
                    .get_cursor_moving(&self.obj, position, at, MoveCursor::Before)?
            }
            _ => self.doc.get_cursor(&self.obj, position, at)?,
        };
        if r["bytes"] == json!(true) {
            return Ok(json!(hex::encode(cursor.to_bytes())));
        }
        Ok(json!(cursor.to_string()))
    }
    fn position(&self, r: &J) -> Result<J> {
        if !r["element"].is_null() {
            let id = string(&r["element"])?;
            return Ok(json!(self.elements()?.iter().position(|x| x == id)));
        }
        let cursor = match &r["bytes"] {
            J::Null => Cursor::try_from(string(&r["cursor"])?)?,
            bytes => Cursor::try_from(hex::decode(string(bytes)?)?)?,
        };
        // Only 0.13.0 has a type of its own for versions.
        #[allow(clippy::useless_conversion)]
        let at = self.at.as_deref().map(Into::into);
        Ok(json!(self
            .doc
            .get_cursor_position(&self.obj, &cursor, at)?))
    }
}

// What each document knows about each peer that it has connected to.
type Sessions = HashMap<(String, String), State>;
fn session(r: &J) -> Result<(String, String)> {
    Ok((string(&r["doc"])?.into(), string(&r["peer"])?.into()))
}

// The unit that a document's text positions count, which its data does not store.
fn unit(r: &J) -> Result<TextEncoding> {
    Ok(match r["unit"].as_str() {
        None => TextEncoding::UnicodeCodePoint,
        Some("utf8") => TextEncoding::Utf8CodeUnit,
        Some("utf16") => TextEncoding::Utf16CodeUnit,
        Some("grapheme") => TextEncoding::GraphemeCluster,
        Some(_) => return Err("unknown unit".into()),
    })
}
fn unit_name(encoding: TextEncoding) -> &'static str {
    match encoding {
        TextEncoding::UnicodeCodePoint => "scalar",
        TextEncoding::Utf8CodeUnit => "utf8",
        TextEncoding::Utf16CodeUnit => "utf16",
        TextEncoding::GraphemeCluster => "grapheme",
    }
}
fn author(r: &J) -> Result<Option<Author<'static>>> {
    let bytes =
        (!r["author"].is_null()).then(|| hex::decode(string(&r["author"])?).map_err(Box::from));
    bytes.transpose().map(|b| b.map(Author::from))
}
// Open saved bytes. Without any, this makes an empty document.
fn open(r: &J, data: &[u8]) -> Result<AutoCommit> {
    let mut options = LoadOptions::new().text_encoding(unit(r)?);
    if let Some(author) = author(r)? {
        options = options.author(author);
    }
    if r["allowMissing"] == json!(true) {
        options = options.on_partial_load(OnPartialLoad::Ignore);
    }
    Ok(AutoCommit::load_with_options(data, options)?)
}

// Pin actor IDs for reproducible unattested test histories.
#[allow(deprecated)]
fn request(docs: &mut HashMap<String, AutoCommit>, sessions: &mut Sessions, r: J) -> Result<J> {
    let op = string(&r["op"])?;
    if op == "hello" {
        return Ok(json!({
            "protocol": 2,
            "version": env!("CARGO_PKG_VERSION"),
            "capabilities": [
                "core@1", "list@1", "text@1", "counter@1", "binary@1", "changes@1",
                "history@1", "conflicts@1", "conflict-values@1", "queue@1", "numeric64@1",
                "list-text@1", "text-elements@1", "marks@1", "spans@1", "cursors@1", "cursor-before@1",
                "list-cursors@1", "cursor-exchange@1", "elements@1", "sync@1",
                "patches@1", "incremental@1", "edit-at@1", "edit-patches@1", "metadata@1",
                "authors@1", "read-only-sync@1", "read-only-switch@1", "start-cursors@1", "cursor-bytes@1",
                "replace-block@1", "missing-changes@1", "rescue@1", "utf8@1", "utf16@1",
                "grapheme@1"
            ]
        }));
    }
    if op == "reset" {
        docs.clear();
        sessions.clear();
        return Ok(J::Null);
    }
    let name = string(&r["doc"])?;
    if matches!(op, "create" | "fork" | "load" | "rescue") {
        let doc = match op {
            "create" => open(&r, &[])?,
            "fork" => {
                let source = docs.get_mut(string(&r["from"])?).ok_or("missing source")?;
                match author(&r)? {
                    None => source.fork(),
                    #[cfg(not(feature = "infallible-actor"))]
                    author => source.fork_with_author(author)?,
                    #[cfg(feature = "infallible-actor")]
                    author => source.fork().with_author(author),
                }
            }
            "rescue" => open(&r, &[])?,
            _ => open(&r, &hex::decode(string(&r["data"])?)?)?,
        };
        let doc = doc.with_actor(ActorId::from(hex::decode(string(&r["actor"])?)?));
        #[cfg(not(feature = "infallible-actor"))]
        let doc = doc?;
        let mut doc = doc;
        if op == "rescue" {
            // A rescue gives the contents alone, so they start a new history.
            let data = hex::decode(string(&r["data"])?)?;
            if let hydrate::Value::Map(contents) = Automerge::rescue(&data)? {
                doc.init_root_from_hydrate(&contents)?;
                doc.commit_with(CommitOptions::default().with_time(0));
            }
        }
        docs.insert(name.into(), doc);
        return Ok(J::Null);
    }
    let mut doc = docs.remove(name).ok_or("missing document")?;
    let watched = !r["patches"].is_null();
    if watched {
        doc.update_diff_cursor();
    }
    let out = (|| -> Result<J> {
        Ok(match op {
            "edit" => {
                let past = !r["at"].is_null();
                if past {
                    doc.isolate(&heads(&r["at"])?);
                }
                let done = array(&r["do"])?
                    .iter()
                    .try_for_each(|m| mutate(&mut doc, m));
                if done.is_ok() {
                    let time = r["time"].as_str().map_or(Ok(0), str::parse)?;
                    let mut options = CommitOptions::default().with_time(time);
                    if let Some(message) = r["message"].as_str() {
                        options.set_message(message);
                    }
                    doc.commit_with(options);
                } else {
                    doc.rollback();
                }
                if past {
                    doc.integrate();
                }
                done?;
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
                    inspect_at(&mut doc, heads(&r["at"])?)?
                }
            }
            "cursor" => Sequence::open(&doc, &r)?.cursor(&r)?,
            "position" => Sequence::open(&doc, &r)?.position(&r)?,
            "elements" => json!(Sequence::open(&doc, &r)?.elements()?),
            "save" => json!(hex::encode(doc.save())),
            "saveIncremental" => match &r["since"] {
                J::Null => saved(&doc.save_incremental()),
                since => saved(&doc.save_after(&heads(since)?)),
            },
            "loadIncremental" => {
                doc.load_incremental(&hex::decode(string(&r["data"])?)?)?;
                J::Null
            }
            "diff" => {
                let (before, after) = (heads(&r["before"])?, heads(&r["after"])?);
                packed_patches(
                    unit_name(doc.text_encoding()),
                    doc.diff(&before[..], &after[..]),
                )?
            }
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
            "connect" => {
                let mut state = match &r["state"] {
                    J::Null => State::new(),
                    s => State::decode(&hex::decode(string(s)?)?)?,
                };
                state.set_read_only(r["readOnly"] == json!(true));
                sessions.insert(session(&r)?, state);
                J::Null
            }
            "setReadOnly" => {
                let state = sessions.get_mut(&session(&r)?).ok_or("not connected")?;
                state.set_read_only(r["value"].as_bool().ok_or("expected boolean")?);
                J::Null
            }
            "saveSync" => {
                json!(hex::encode(
                    sessions.get(&session(&r)?).ok_or("not connected")?.encode()
                ))
            }
            "send" | "receive" => {
                let state = sessions.get_mut(&session(&r)?).ok_or("not connected")?;
                let sync = doc.sync();
                #[cfg(not(feature = "infallible-actor"))]
                let sync = sync?;
                let mut sync = sync;
                if op == "send" {
                    json!(sync
                        .generate_sync_message(state)
                        .map(|m| hex::encode(m.encode())))
                } else {
                    let message = Message::decode(&hex::decode(string(&r["data"])?)?)?;
                    sync.receive_sync_message(state, message)?;
                    J::Null
                }
            }
            _ => return Err("unknown operation".into()),
        })
    })();
    let out = match out {
        Ok(_) if watched => packed_patches(unit_name(doc.text_encoding()), doc.diff_incremental()),
        out => out,
    };
    docs.insert(name.into(), doc);
    out
}
fn main() {
    let mut docs = HashMap::new();
    let mut sessions = Sessions::new();
    for line in io::stdin()
        .lock()
        .lines()
        .map_while(std::result::Result::ok)
    {
        let reply = match request(
            &mut docs,
            &mut sessions,
            serde_json::from_str(&line).unwrap_or(J::Null),
        ) {
            Ok(v) => json!({"ok":v}),
            Err(e) => json!({"error":e.to_string()}),
        };
        println!("{reply}");
    }
}
