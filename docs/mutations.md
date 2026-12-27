# Would the evaluator notice?

Run `node --test tests/mutations.test.js` after installing the root and JavaScript adapter dependencies. `npm test` includes it. No native build is needed for this file.

These are **15 representative fault injections**, reconstructed from review descriptions. The original scripts and a complete list of the reported 24 experiments aren't available. This isn't an exact replay or a coverage fraction. The unidentified experiments remain unclassified.

[The tests](../tests/mutations.test.js) run each complete schedule unchanged through `evaluate` first. The control must pass, including the extra history check for the ballot. Each rerun resets the real JavaScript processes and changes one behavior in a test-only wrapper. Some faults change requests; others change what a read reports, not the underlying file. Modified observations must still validate. The test requires the specific difference path and expected and actual values, not just a failed status. A crash, rejection, unsupported case or unrelated difference won't do.

| Review | Control | Injected behaviors and where to notice them |
| --- | --- | --- |
| #54 | `values`, seed 42 | Drop a losing title (`merged` candidate set); choose that loser (`mergedWinner` visible title); hide a whole tip (`merged` head count). |
| #55 | `values`, seed 44 | Verify three distinct writers assign the same status. Lose the status (`mergedWinner`); hide a writer's tip or invent a second distinct status (`merged`). |
| #57 | [unicode-map-keys](../scenarios/interop/unicode-map-keys.json) | Normalize imported pointers or map keys separately (`loaded` loses the NFD entry); delete both spellings in one edit (`remaining` loses the edited entry). |
| #58 | `pastvalues`, seed 44 | Lose past conflicts only on the final reload (`c-at-merged`); borrow today's conflicts for a conflict-free past (`a-at-partial-b`). |
| #59 | [offline-votes](../migrations/offline-votes.json) | Acknowledge a no-op merge (`merged` votes); duplicate the offline increment (`local` votes); report a rewritten import hash (`opened` heads); write as the wrong reader actor (`counted` authors). |

The values schedules expose only distinct candidate sets, like a binding without conflict operation IDs. A hidden tip is also removed from the graph and author map so that history stays internally consistent. For the wrong author, ordinary evaluation **must pass**: the same unexpected author really wrote the change everywhere it appears. Only `checkBallotHistory` knows the intended author.

This tests evaluator sensitivity, not Swift behavior, actual file corruption, mixed-version routing or every schedule. The three ballot roles use separate processes of the same JavaScript pin. Keep running the normal matrix and migration checks. When adding a fault, pin a passing control and verify the triggering condition and first meaningful difference. If a generator changes, inspect its new writes before changing a seed or diagnostic.
