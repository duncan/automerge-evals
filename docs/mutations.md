# Would the evaluator notice?

Run `node --test tests/mutations.test.js` after installing the root and JavaScript adapter dependencies. `npm test` includes it. No native build is needed for this file.

These are **25 fault injections**: 15 representative examples and ten more based on earlier reviews. An earlier report described 24 experiments. We don't have the original scripts or a complete list, so this is neither an exact replay nor a coverage fraction. Review numbers refer to this project. The injected faults are not evidence of upstream defects, even when a scenario also tracks a real regression.

[The tests](../tests/mutations.test.js) run each complete schedule unchanged through `evaluate` first. The control must pass, including the extra history check for the ballot. Each rerun resets the real JavaScript processes and changes one behavior in a test-only wrapper. Some faults change requests; others change what a read reports, not the underlying file. Modified observations and patch replies must still validate. The test requires the specific difference path and expected and actual values, not just a failed status. A crash, rejection, unsupported case or unrelated difference won't do.

| Review | Control | Injected behaviors and where to notice them |
| --- | --- | --- |
| #54 | `values`, seed 42 | Drop a losing title (`merged` candidate set); choose that loser (`mergedWinner` visible title); hide a whole tip (`merged` head count). |
| #55 | `values`, seed 44 | Verify three distinct writers assign the same status. Lose the status (`mergedWinner`); hide a writer's tip or invent a second distinct status (`merged`). |
| #57 | [unicode-map-keys](../scenarios/interop/unicode-map-keys.json) | Normalize imported pointers or map keys separately (`loaded` loses the NFD entry); delete both spellings in one edit (`remaining` loses the edited entry). |
| #58 | `pastvalues`, seed 44 | Lose past conflicts only on the final reload (`c-at-merged`); borrow today's conflicts for a conflict-free past (`a-at-partial-b`). |
| #59 | [offline-votes](../migrations/offline-votes.json) | Acknowledge a no-op merge (`merged` votes); duplicate the offline increment (`local` votes); report a rewritten import hash (`opened` heads); write as the wrong reader actor (`counted` authors). |

The values schedules expose only distinct candidate sets, like a binding without conflict operation IDs. A hidden tip is also removed from the graph and author map so that history stays internally consistent. For the wrong author, ordinary evaluation **must pass**: the same unexpected author really wrote the change everywhere it appears. Only `checkBallotHistory` knows the intended author.

## Ten faults based on earlier reviews

Each row gives the trigger and the first difference (expected → actual). For patches, the expected state comes from the real document after the operation and the actual state from replaying the modified patches. The patch shapes used to trigger these faults belong to the JavaScript pin, not to the protocol.

| Review | Control | Injection | Evidence |
| --- | --- | --- | --- |
| #32 | [sync-saved-state-used](../scenarios/sync/sync-saved-state-used.json) | After 40 shared changes, omit `state` only on `a`'s saved reconnect to `b`. | `resumed/smallerThan`: true → false. The first message is no longer smaller than `fresh`. |
| #33 | [sync-unknown-need](../scenarios/sync/sync-unknown-need.json) | After `b` receives the literal request for the unknown hash (32 bytes of `11` hex), replace its nonempty reply with null. | `reply/quiet`: false → true. |
| #32 | [sync-formatted-text](../scenarios/sync/sync-formatted-text.json) | Strip bold from both marks and spans on receiver `b`, keeping the paragraph and text. | `b_done/marks/~1t`: bold on `[7,11)` → missing. Marks fail first. |
| #32 | [sync-formatted-text](../scenarios/sync/sync-formatted-text.json) | Strip bold only from the receiver's spans, leaving the mark range intact. | `b_done/spans/~1t/1/text`: `"plain "` → `"plain bold"` after the runner joins adjacent unmarked runs. |
| #33 | [patch-list-last-counter](../scenarios/patches/patch-list-last-counter.json) | Move the merge insertion of `next` from list index 1 to 0, leaving the increment alone. | `before/patched/state/l/list/0/counter`: counter `3` → string `next`. |
| #42 | [patch-load-into-empty](../scenarios/patches/patch-load-into-empty.json) | Load the file into empty `b` but return no patches instead of the nonempty `loadIncremental` stream. **Wire analogue only**: no change to the loader or its internal patch collection. | `empty/patched/state/l`: list containing `x` → missing. |
| #42 | [patch-own-edits](../scenarios/patches/patch-own-edits.json) | Drop the edit's last patch, deleting one character at `t[2]` after inserting `X`. | `before/patched/state/t/text`: `aXcf` → `aXbcf`. |
| #42 | [cursor-before-its-time](../scenarios/cursors/cursor-before-its-time.json) | Omit `at` only for the lookup of `X` at `early` (`ab`), not `late` (`aXb`). | `a`: `position rejection` → `accepted` (index 1). |
| #42 | [past-counter-decremented](../scenarios/history/past-counter-decremented.json) | On the read at `down`, substitute today's map counter only. | `past/state/c/counter`: `7` → `12`. |
| #33 | [wide-merge](../scenarios/history/wide-merge.json) | Remove the last change from the eight exported since `at_8`. | `since_at_8/count`: 8 → 7. This checks length, not a same-length substitution. |

## Limits

This tests evaluator sensitivity, not Swift behavior, actual file corruption, mixed-version routing or every schedule. The three ballot roles use separate processes of the same JavaScript pin. Keep running the normal matrix and migration checks. When adding a fault, pin a passing control and verify the triggering condition and first meaningful difference. If a generator changes, inspect its new writes before changing a seed or diagnostic.
