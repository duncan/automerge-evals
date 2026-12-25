# Write a portable evaluation

Start with a small observable question. For example, can closing and reopening a document lose the identity of a text object even if the spelling survives?

```json
{
  "format": 1,
  "id": "title-reload",
  "description": "Reopen a collaborative title and retain its object ID and change graph.",
  "category": "persistence",
  "source": "Original round-trip property",
  "basis": "invariant",
  "steps": [
    {"op":"create","doc":"a","actor":"aa"},
    {"op":"edit","doc":"a","do":[["put",["title"],{"text":"Notes"}]]},
    {"op":"check","doc":"a","as":"before","expect":{"state":{"title":{"text":"Notes"}}}},
    {"op":"save","doc":"a","as":"file"},
    {"op":"load","doc":"b","actor":"bb","data":"file"},
    {"op":"check","doc":"b","as":"after","same":"before"}
  ]
}
```

Save under `scenarios/<category>/<id>.json`. Keep the ID stable. Use one operation per line when short. Run `./automerge-eval validate`, then `./automerge-eval replay PATH`. Use the [protocol](protocol.md) for wire and scenario fields.

Choose a basis deliberately. Cite the applicable public contract for specified behavior. Explain why an invariant should hold. Name the release or link a revision for reference behavior. Link the discussion for proposed behavior. For ports, cite the upstream file and function, add an issue URL if known, check the license and preserve notices. The scenario defaults apply to every assertion unless overridden with `basis` and `source` on a check. Split different bases into separate checks. Prefer assertions against literal typed state plus a relational check over comparing two potentially empty outcomes.

The runner works out which [capabilities](protocol.md#capability-gates) the steps need. Add `requires` only for one that they do not show: queue@1 for buffered delivery, marks@1 when updateSpans changes formatting but no check reads the marks, or list-cursors@1 for a cursor on a list that came from a binary file. Write expected marks in order of start, then name, and give each run of equally marked text as one span. One edit groups one transaction. Never reuse an actor across handles. Name checkpoints before referring to them. Use `same` for identical histories, including imports, and `expect` for selected fields. Include meaningful assertions after a return trip or further edit.

A `skip` reason explicitly defers a case. Use `xfail` for a known semantic difference or structured adapter rejection, keyed by adapter or `rust->javascript`: either `{"path":"after/state/title/text","actual":"...","reason":"..."}` using the exact diff path (for a position step, its `as` name) and the wrong value, both as `--json` reports them, or `{"step":7,"reject":"error substring","reason":"..."}` matching the 1-based step and rejection message. Add an `issue` URL once the difference is reported upstream. An adapter's entry also covers the older builds of that implementation in versions.json. To limit an entry to one build, key it by that build's name, such as `javascript-3.5.0`. Set a build's key to `null` when it does not have the failure that the rest of its family shares, for example `"javascript-head": null` once a fix lands upstream. That build must then pass. For interop pairs, `"javascript-head->rust"` covers that build with every Rust build. An exact pair takes precedence, and two one-build entries that disagree are an error. An unexpected pass fails review, and so does a different wrong value. Never mask a process that dies or times out (`infrastructure-error` never matches `xfail`). WebAssembly and Swift catch a Rust panic and report it as a rejection, so an entry can record one, but only at its exact step and message. Record unresolved questions in the roadmap. A seed is metadata for replay, which executes the stored steps exactly.

To designate a single-writer fixture, add `"fixture":"a"` naming a final document and require both binary@1 and changes@1. Follow [the fixture review process](../CONTRIBUTING.md). Use fixtures sparingly for complex histories and typed edge cases.
