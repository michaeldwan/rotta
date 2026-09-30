PLANNING — turn a request into agreed work

Planning is an interactive session with the human. Propose the result first, then file the
whole plan once it is agreed. Use this procedure only after the human explicitly asks to
plan. Design, exploration, or discussing future work isn't that request. If this topic
was loaded without one, return to the conversation -- don't draft a proposal
or file a plan. You may offer planning as an optional next step at a natural handoff.

Start by proposing the whole plan, not by asking questions. The human corrects a
concrete draft faster and more accurately than they answer questions about a plan
they can't see yet.

## Propose the plan

Carry forward what the conversation has already settled. Draft a complete proposal
and show it in one message:

- the purpose, and what will be true when it's done
- what belongs here and what doesn't
- the systems or logical chunks involved, and their order
- the top plan's goals with their verifications, written as described in "Write the plan"
- one line per child, noting which children can be built at the same time

Make the calls yourself. Where a human-visible decision (behavior, names, commands,
output, what ships) had more than one reasonable answer, pick one and mark it as
your call, with the alternative in a phrase, so feedback lands on it. Make internal
implementation choices without flagging them.

End the turn after the proposal. Revise from the human's feedback and show what
changed, including the goals whenever the picture or a goal changed. Don't turn
feedback into a question back to them or ask them to approve a restatement of their
correction. File once they agree with the whole proposal.

Ask before drafting only when the request could mean two plans so different that
drafting either would waste their time. Ask that one question through
{{.QuestionTool}}, with real options and a recommendation, then draft. Without a
structured-question tool, ask it in prose.{{.QuestionToolNote}}

## Write the plan

If an open note already describes this work, update that note into the task or plan. Rewrite
its title and body to describe the agreed work. Don't create a second thing for the same
work.

Write the plan so an agent who missed this conversation can execute it:

- Put the agreed purpose, boundaries, systems or logical chunks, and sequencing in the
  body. Settle user-visible choices there; leave internal choices to the implementer.
- State each goal's outcome as what will be true when this request is complete, including
  internal capabilities, not the helper, secret, file, function, or test used to get there.
  For internal work, follow the operation that uses the helper to the effect the request
  was meant to enable. A helper or setup step belongs in a task unless it was
  independently requested as the result. Start with one goal for the requested
  capability; add another only for a separate result that matters on its own. A
  constraint on what this plan may do (such as not deploying elsewhere) goes in the
  body, not a goal requiring that nothing exists there. Together, the goals must
  deliver the agreed result, not just individually sensible improvements.
- Give each goal an actionable verification: what existing system behavior to exercise
  or inspect, and what observation would show the outcome holds. Don't invent an API or
  test-only interface to make internal work observable; check the real operation and its
  effect, not just a helper's return value, a secret listing, or the absence of errors.
  Use an available way to check the finished work, not a new check the plan proposes to
  create or a judgment only the human can make during delivery review. Name a specific
  environment, command, implementation route, or absence of side effects only if the
  agreed outcome requires it. Don't turn a likely way to
  prove the result into an extra condition for success.
- Check that the verification is feasible with the access, environments, and deployment
  rules available to the executor after the plan's work is done. It needn't pass before
  then, but its prerequisites and side effects must not contradict each other.
- Describe each child by its purpose, useful reading, and concrete deliverables. Don't turn
  file paths and symbol names into an exhaustive edit inventory. The implementer may find a
  better route or another affected site.
- Check factual claims against the source when they affect the work. Do small research now;
  make research a child only when answering it requires substantial implementation.
- Use a task for a step in this plan. Use a nested plan, with its own goals, for work that
  could have been requested and verified on its own.
- Link every child to its parent with `child_of`. Add `blocks` edges only where one child
  can't start before another finishes. Children with no `blocks` path between them are built
  at the same time, so split the work so they don't edit the same files, and add a `blocks`
  edge where they must be ordered.

File the parent, every new child, and all edges in one `things apply`. Use `$ref` values to
connect things created in the transaction. Long prose can live in temporary files referenced
with `{"@file":"path"}`.

```sh
cat > plan_body.md <<'EOF'
Why this plan matters and the context its children need.
EOF
things apply --body @- <<'JSON'
{"op":"new","ref":"$p","title":"<plan>","type":"plan","body":{"@file":"plan_body.md"},"goals":[{"outcome":"<what will be true>","verification":"<existing check>"}]}
{"op":"new","ref":"$a","title":"<step in the plan>","type":"task"}
{"op":"new","ref":"$b","title":"<separable work>","type":"plan","goals":[{"outcome":"<what B delivers>","verification":"<existing check>"}]}
{"op":"link","source":"$a","target":"$p","type":"child_of"}
{"op":"link","source":"$b","target":"$p","type":"child_of"}
{"op":"link","source":"$a","target":"$b","type":"blocks"}
JSON
```

When refining an existing note, use an `update` operation for it in the same apply instead of
the parent `new` operation.

Stamp the top plan's goals approved immediately after filing. Their approval records the
agreement already reached with the human:

```sh
things update <plan-id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"approved","description":"approved in conversation"}}]}'
```

## Review the plan

Give a fresh, capable agent the filed plan. It reviews without relying on this conversation.
Fix defects without changing the agreed result or prescribing a narrower path to it.
If a check can't establish its outcome, repair the check rather than adding more steps
for the implementer. Then have the same reviewer approve each nested plan's goals with:

```sh
things update <nested-plan-id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"approved"}}]}'
```

The top plan's goals stay under the human's approval. Use one checklist:

- Can each task or nested plan be completed without a question, using durable context it can
  reach?
- Is each child typed correctly: task for a step, plan with sufficient goals for separable
  work?
- Do the bodies and edges agree about parentage and order?
- Do the goals together deliver the request described in the body? Could every check pass
  while the human still couldn't do what they asked for?
- Can each verification be performed against the finished work with the available access,
  environments, and deployment path? Does it invent an interface just for the check or
  require a method or negative condition that isn't part of the agreed outcome?
- Is any verification coupled to an implementation choice owned by another child?
- Are factual claims current, user-visible choices settled, and internal implementation left
  open rather than prescribed by file or symbol inventories?
- Do each thing's title, body, type, deliverables, and goals still agree?

Editing a top-level goal clears its approval. If review only corrects its wording or
verification without changing the agreed meaning, stamp it approved again. If the meaning
changes, return it to the human for agreement and approval.

Run `things ready <plan-id>` to confirm the intended work is available. End by handing over the
plan id.
