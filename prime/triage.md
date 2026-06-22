TRIAGE — "what's the state of everything?"

Triage is gardening the pile, not setting direction. "What matters next" is human judgment
that ends in planning; triage keeps the substrate honest so that judgment has clean inputs.
The human surface is one prompt: "let's triage."

To check whether a thing about some topic already exists before filing or planning, search by
text: `things list --filter '{"search":"extension plugin"}'` — a case-insensitive substring
scan over title/body/outcome/conditions and comments. That is the canonical lookup; reach for
it instead of a `things list | grep` pipe.

PROCESS THE PILE:
  - NEW OBSERVATIONS (`status=observed`, no commitment): each becomes `planned` (declare an
    outcome — the observed→planned step IS planning) or `canceled` (with a message). Nothing
    stays an undecided observation forever.
  - ESCALATIONS: accept the ones agents bounced up; route each to planning or close it.
  - DRAIN COMMENTS off shipped work. A comment whose content is project-wide — a convention,
    a lesson, a decision that should bind future work — gets promoted to its durable home
    (AGENTS.md, prime, or a skill) via a ticket, not left buried on a closed thing. Then
    prune the consumed and the stale: data does not live forever, and a pile of dead comments
    is noise.
  - SHARPEN BACKFILLED OUTCOMES: work that landed with a vague or after-the-fact outcome gets
    its outcome tightened, so the audit trail means something.
  - IN-FLIGHT PLAN COVERAGE: for a plan whose path rerouted in flight, re-check that its live leaf set
    still covers its outcome. Leaves go green one at a time and the decomposition can drift —
    every child can land `done` and the plan still miss what it was for. If the open and shipped
    leaves no longer add up to the outcome, file the gap or re-plan; don't wait for an all-green
    plan to expose it. Leaf-green is necessary, not sufficient.
  - DELETE vs CANCEL — different axes. `canceled` is a work decision: real work you won't ship,
    kept visible and queryable. `things delete <id>` is about record existence: the row should
    not exist anywhere — a test record, a mistaken entry, an accidentally-filed secret. Delete
    tombstones the thing and the rows it owns and removes it from every read surface, and
    deletes its audit trail too (`things log` returns not-found); the deletion syncs and there
    is no undelete. Cancel the work that won't happen; delete the record that should never have existed.

Triage ENDS by asking "what's next?" — which is a planning question, so it loops back to
`things prime planning`. Triage never sets direction itself; it hands a clean board to the
human who does.
