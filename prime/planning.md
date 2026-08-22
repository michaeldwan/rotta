PLANNING — turn a request into agreed work

Planning is an interactive session with the human. Shape the result first, then file the
whole plan once it is agreed.

Put every proposal to the human through {{.QuestionTool}}, one per turn, and end the turn
there — don't continue until they answer. Without a structured-question tool, ask the one
question in prose, name your recommendation, and end the turn the same way.{{.QuestionToolNote}}

## Agree on the result

Start by proposing, in one sentence, what will be true when the work is done. If the human
revises it, propose the revised version.

Work out which decisions would change what the human receives: behavior, names, commands,
output, and what ships. Propose those decisions one at a time, with real options and a
recommendation. Make internal choices yourself. Don't spend the human's turns on private
structure or implementation mechanics.

Turn the agreed result and decisions into the top plan's goals and propose them one at a
time. File nothing until the result, visible decisions, and goals are agreed.

## Write the plan

If an open note already describes this work, update that note into the task or plan. Rewrite
its title and body to describe the agreed work. Don't create a second thing for the same
work.

Write the plan so an agent who missed this conversation can execute it:

- State each goal's outcome as what will be true when the request is complete. Don't make an
  implementation artifact, file, function, or test the outcome.
- Give each goal a verification that can be run or walked now. Name the command or what to
  inspect and what result passes. Don't depend on a check this plan proposes to create or on
  a judgment only the human can make during delivery review.
- Settle user-visible choices in the body. Leave internal implementation choices to the
  implementer.
- Describe each child by its purpose, useful reading, and concrete deliverables. Don't turn
  file paths and symbol names into an exhaustive edit inventory. The implementer may find a
  better route or another affected site.
- Check factual claims against the source when they affect the work. Do small research now;
  make research a child only when answering it requires substantial implementation.
- Use a task for a step in this plan. Use a nested plan, with its own goals, for work that
  could have been requested and verified on its own.
- Link every child to its parent with `child_of`. Add `blocks` edges only where one child
  can't start before another finishes.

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
Fix every defect it finds, then have the same reviewer approve each nested plan's goals with:

```sh
things update <nested-plan-id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"approved"}}]}'
```

The top plan's goals stay under the human's approval. Use one checklist:

- Can each task or nested plan be completed without a question, using durable context it can
  reach?
- Is each child typed correctly: task for a step, plan with sufficient goals for separable
  work?
- Do the bodies and edges agree about parentage and order?
- Does every outcome describe the completed request, and can every verification be performed
  against the finished work?
- Is any verification coupled to an implementation choice owned by another child?
- Are factual claims current, user-visible choices settled, and internal implementation left
  open rather than prescribed by file or symbol inventories?
- Do each thing's title, body, type, deliverables, and goals still agree?

Editing a top-level goal clears its approval. If review only corrects its wording or
verification without changing the agreed meaning, stamp it approved again. If the meaning
changes, return it to the human for agreement and approval.

Run `things ready <plan-id>` to confirm the intended work is available. End by handing over the
plan id.
