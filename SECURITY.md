# Security

## Reporting a vulnerability

Report it privately through
[GitHub's vulnerability reporting](https://github.com/michaeldwan/rotta/security/advisories/new)
for this repo. Please don't open a public issue for it.

## Who can reach what

**On Cloudflare,** every request goes through Cloudflare Access. The Worker
accepts a request only when Access vouches for a signed-in person's email, and
records that email on every change they or their agents make. Requests
without one get a 401, including Access service tokens. Headers a client sends
claiming to be someone are ignored.

Everyone your Access policy lets in can read and write every project on that
deployment. There are no per-project permissions, so people who shouldn't see
each other's work need separate deployments.

`/_/health` answers without sign-in at the Worker. Access still sits in front
of the whole hostname.

**On your machine,** `mise run worker-dev` listens on `127.0.0.1` with no
sign-in, so anything running on your machine can use it. It's the development
server, meant for sample data.

## What your agents read

Agents treat what's in a project as instructions about the work: plan bodies,
task descriptions, comments and notes. Anyone who can write to a project can
put text there that your agents will read and act on. Give access only to
people you'd let direct your agents.

## Where your data goes

Projects live in Durable Objects on your Cloudflare account, and nightly
backups go to a private R2 bucket on the same account. Summaries are made by
Workers AI on your account, so the title, body, and goals of each plan, task,
and note are sent to the model you configure.
