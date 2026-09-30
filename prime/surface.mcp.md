{{define "commands"}}## Tools

`show`, `list`, `tree`, and `ready` read things. `new`, `comment`, `update`, `link`,
`unlink`, and `delete` write them, and `apply` runs several writes in one transaction.
`claim` and `release` hold work. `prime` loads a procedure. Each tool's schemas give its
input and output. {{if .Skills}}A human starts `/skill:things-execute <ids>`,
`/skill:things-planning`, or `/skill:things-triage`.{{else}}A human starts `execute`, `planning`, or `triage` as a prompt.{{end}}
{{end}}

{{define "calls"}}Procedures write a call as an operation and its JSON input: call the tool of that name
with that input as its arguments. `apply` takes its ops as an `ops` array, in order.
{{end}}

{{define "claims"}}`claim` returns a `token`. Pass it to `claim` to re-claim and to `release` to
release only what it holds; `release` without it drops the claim whoever holds it.{{end}}

{{define "projects"}}## Project

Every call works within the project named under "Current context": `list`, `tree`, and
`ready` search it, and `new` files into it. No tool takes a project.
{{end}}

{{define "footer"}}
## Tools

{{template "calls" .}}
Load a procedure with the `prime` tool.
{{end}}
