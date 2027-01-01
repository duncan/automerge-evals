# Read marked text from changes

```sh
./automerge-eval mark-read --adapter rust --seed 42 --json
```

**What does this history show?** A reader can answer without deciding where to type or how a writer should interpret a user's intent. In particular a concurrent insertion can land inside a mark whose boundary does not expand. This suite checks the display of the stored operations in the pinned Rust 0.13.0 and JavaScript 3.6.0 model. It does not replace the separate [start](../scenarios/rich-text/mark-concurrent-start.json) and [end](../scenarios/rich-text/mark-concurrent-end.json) expectations about concurrent typing. Their failures remain failures of those expectations.

## Profile

Advertise `root-text-mark-read@1`, or all of `core@1`, `text@1`, `marks@1`, `spans@1`, `changes@1` and `conflicts@1`. If both are offered the general profile takes precedence. A narrow reader handles `reset`, `create`, `apply`, `inspect` and `changes`. No mark, splice, edit, document or historical query API is required. A missing capability set is unsupported; refusing an admitted input after opting in fails the route.

Use the [single scalar text](text-splices.md) shape and limits, except that a change after creation may instead be a pair of mark boundaries. Use at most 64 changes, 512 operations (both boundaries count), 16 actors with IDs of 1–32 bytes, and a root key of 1–256 UTF-8 bytes. Each export is limited to 16 KiB of stored change bytes.

A name is 1–256 exact UTF-8 bytes. Values are tagged Booleans, strings of 0–256 UTF-8 bytes or null for removal. For each visible scalar charge 32 plus the name and any string value in UTF-8 bytes for each winning non-null mark. The total must not exceed 131,072 at any scheduled cut. This bounds repeated output separately from the change history. No blocks, numeric values, multiple pairs or combinations of edits in one change.

## Reading a cut

An action-7 begin and end occupy insertion slots but no text positions. The end closes the begin by the same actor with the preceding counter. A splice may attach to either boundary. Walk the insertion order including deleted slots. At each visible scalar, the greatest open begin ID per name wins (numeric counter, then actor bytes). A winning null hides that name; false is a value. The expansion flags affect how the input was written, not this walk. Retain them in the change bytes. See the pinned [mark implementation](https://github.com/automerge/automerge/blob/5d528e77734afda035495be74805fbf32004ee8f/rust/automerge/src/marks.rs#L266-L320).

In addition to the six text observation fields, require both `marks` and `spans`, including `{}` when nothing is reported. Ranges join adjacent scalars with the same value independently for each name; spans join adjacent scalars with the same complete set of values. Offsets count Unicode scalars. No normalization of names, values or text. The narrow profile reports maximal runs without nulls. For general adapters accept [protocol normalization](protocol.md#observation) of split runs and removed marks. Range array order does not matter.

## Cases

The 49 histories (48 fixed and one seeded) give 98 routes. `edge-*` changes which operation ID wins using both actor and counter order. At the same anchor, concurrent typing is ordered against the boundary by ID for **all four** expansion settings. `stacked-*` switches the order of overlapping ends, while `expired-*` keeps an anchor around after its last visible letter goes away. `equivalent-names` requires both U+00E9 and U+0065 U+0301 on the same scalars. `name-bytes` reaches both 256-byte limits. The schedules include text whose first insertion follows a mark begin or end, not a visible scalar.

## Delivery

The runner constructs the complete inputs before starting a reader. No candidate or live reference chooses which operations to test. Each history starts in two fresh processes. In one deliver the first ready change in schedule order; in the other deliver the last ready one, wrapping every second change in type 2. Even a linear history thus tests a different carrier. Do not reverse dependencies.

After each single-change delivery inspect the entire cut, compare the full export with all canonical input changes in dependency order, and compare the export since the preceding heads with that one change. After the last cut require an empty export since current heads. Validate and unwrap carriers as in [text splices](text-splices.md). A wrong hidden operation, altered flag or missing dependency can fail even when every visible scalar matches. No divergence in one order excuses a difference in the other.

The report retains the scheduled transactions and their digest. The digest covers the scheduled inputs alone, not a reference run or the product version. `step` counts deliveries begun and `heads` records the final cut on success. A seed replays the input schedule, not a performance measurement. Exit 0 requires every scheduled route to pass; exit 1 includes failure and unsupported, and exit 2 signals infrastructure or usage errors.
