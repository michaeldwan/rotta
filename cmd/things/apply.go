package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/opline"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/thingserr"
)

// ApplyCmd runs a batch of op-tagged operations in ONE transaction.
//
// Input is JSONL (or pretty-printed JSON), one op per value:
//
//	{"op":"new",    "ref":"$plan", "title":"...", ...}
//	{"op":"update", "id":"$plan",  "status":"done", ...}
//	{"op":"link",   "source":"$child", "target":"$plan", "type":"child_of"}
//	{"op":"unlink", "source":"...", "target":"...", "type":"relates_to"}
//	{"op":"delete", "id":"$child"}
//
// A `new` op may declare "ref":"$name"; any later op may use $name anywhere an
// id is accepted (update id, link/unlink source/target). Refs resolve
// forward-only — using one before its declaring op, or one never declared, is
// an error naming the op. Edges are link ops; new payloads carry no inline edge
// fields.
//
// The whole batch is all-or-nothing: a single failing op rolls back every
// preceding op, exits non-zero, and reports the failing op's position. On
// success, per-op results stream as JSONL aligned 1:1 with the input, with
// real ids substituted — each op lands exactly as if it had been issued
// individually.
type ApplyCmd struct {
	Fields string `help:"Comma-separated dotted paths, or a named set: all or slim. Validated against the union of thing and edge fields; each op is projected by its own result type. Default (omitted) is the working view for new/update/delete ops and the trimmed edge default for link/unlink ops; --fields all restores the full row."`
	Payload
}

// applyEnvelope is the loose first-pass decode that reads only the op tag, so
// the dispatcher knows which strict per-op struct to decode into.
type applyEnvelope struct {
	Op string `json:"op"`
}

// applyNewOp is opline.NewOp: a `new` op — the op tag, an optional ref handle,
// and the same create payload `things new` accepts.
type applyNewOp = opline.NewOp

// applyUpdateOp is opline.UpdateOp: an `update` op — the op tag plus `things
// update`'s payload (id + partial fields). The id may be a $ref.
type applyUpdateOp = opline.UpdateOp

// applyEdgeOp is opline.EdgeOp: backs both `link` and `unlink` — the op tag
// plus `things link`'s payload (source/target + edge fields). source/target
// may be $refs.
type applyEdgeOp = opline.EdgeOp

// applyDeleteOp is opline.DeleteOp: a `delete` op — the op tag plus `things
// delete`'s payload (id). The id may be a $ref. Mirrors standalone `things
// delete` — same DeleteThing call, same default cascade over the
// exclusively-owned child_of subtree, same pre-deletion snapshot result.
type applyDeleteOp = opline.DeleteOp

type applyRawOp struct {
	op  string
	raw json.RawMessage
}

func (c *ApplyCmd) Run(ctx context.Context, database *db.DB) error {
	// No --message flag: per-op messages live in each op's payload, and a
	// single flag spanning a heterogeneous batch has no coherent meaning.
	// ApplyCmd embeds the body-only Payload, so Kong rejects --message.
	if c.Reader == nil {
		return missingPayloadError("apply")
	}
	defer c.Reader.Close()

	// Resolve --fields before opening a write transaction: an unknown field
	// aborts the batch without committing any op, keeping apply atomic.
	sels, err := resolveApplySelectors(c.Fields)
	if err != nil {
		return err
	}

	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	// Read and parse the whole stream before touching the DB: a malformed op
	// aborts the batch without ever opening a write transaction. Buffering is
	// fine at CLI scale — same tradeoff runStream documents.
	ops, err := decodeApplyOps(c.Reader)
	if err != nil {
		return err
	}
	if len(ops) == 0 {
		return missingPayloadError("apply")
	}

	a := newApplier(conn)
	results := make([]opResult, len(ops))

	err = db.WithTx(conn, func() error {
		for i, op := range ops {
			res, err := a.apply(op)
			if err != nil {
				return applyLineErr(i+1, op.op, err)
			}
			results[i] = res
		}
		return nil
	})
	if err != nil {
		return err
	}

	enc := newJSONEncoder(os.Stdout)
	failed := 0
	for i, r := range results {
		if emitOpResult(enc, r, sels, ops[i].raw) {
			failed++
		}
	}
	if failed > 0 {
		return errSilentExit
	}
	return nil
}

// decodeApplyOps reads every JSON value from r, extracting each op tag. Parse
// errors carry a context snippet and the op's 1-based position.
func decodeApplyOps(r io.Reader) ([]applyRawOp, error) {
	var ops []applyRawOp
	var inputBuf bytes.Buffer
	dec := json.NewDecoder(io.TeeReader(r, &inputBuf))
	for dec.More() {
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return nil, &thingserr.InvalidJSONError{
				Detail: jsonErrorDetail(err, len(ops)+1, inputBuf.Bytes()),
			}
		}
		if err := schema.ValidateRaw("apply", raw); err != nil {
			return nil, applyLineErr(len(ops)+1, "", err)
		}
		var env applyEnvelope
		if err := json.Unmarshal(raw, &env); err != nil {
			return nil, applyLineErr(len(ops)+1, "", &thingserr.InvalidJSONError{Detail: err.Error()})
		}
		ops = append(ops, applyRawOp{op: env.Op, raw: raw})
	}
	return ops, nil
}

// applier carries the batch-wide state threaded through every op: the $ref
// table being built up, the provenance a `new` op stamps, and a lazily-resolved
// project (see resolveProject).
type applier struct {
	conn *sqlite.Conn
	refs map[string]string
	prov map[string]json.RawMessage
	// resolveProject resolves the project at most once, on the first `new` op
	// that needs it. project.Resolve shells out to git, so binding it lazily
	// keeps a delete/update/link/unlink invocation (or an all-`new`-free batch)
	// from paying a git subprocess it never consumes.
	resolveProject func() (project.Resolution, error)
}

// newApplier builds the write engine over conn: an empty $ref table, the cheap
// env-based provenance stamp, and a memoized project resolver. The singular
// commands (new/update/delete/link/unlink) construct one and drive a single op
// through it, exactly as apply drives a batch — so both share one
// resolve→mutate→effect pipeline. Only a `new` op resolves the project (via
// resolveProject), so the other ops spawn no git process.
func newApplier(conn *sqlite.Conn) *applier {
	return &applier{
		conn:           conn,
		refs:           map[string]string{},
		prov:           provenance.Detect(provenance.Env{}),
		resolveProject: sync.OnceValues(func() (project.Resolution, error) { return project.Resolve(project.Env{}) }),
	}
}

// apply dispatches op by its tag. op.raw was already schema-validated by
// decodeApplyOps against the identical bytes, before the write transaction
// opened — no need to re-validate here.
func (a *applier) apply(op applyRawOp) (opResult, error) {
	switch op.op {
	case "new":
		var line applyNewOp
		if err := strictDecode(op.raw, &line); err != nil {
			return opResult{}, err
		}
		return a.applyNew(line)
	case "update":
		var line applyUpdateOp
		if err := strictDecode(op.raw, &line); err != nil {
			return opResult{}, err
		}
		return a.applyUpdate(line, op.raw)
	case "link", "unlink":
		var line applyEdgeOp
		if err := strictDecode(op.raw, &line); err != nil {
			return opResult{}, err
		}
		return a.applyEdge(line, op.op == "unlink")
	case "delete":
		var line applyDeleteOp
		if err := strictDecode(op.raw, &line); err != nil {
			return opResult{}, err
		}
		return a.applyDelete(line)
	case "":
		return opResult{}, &thingserr.ValidationError{Field: "op", Message: "required"}
	default:
		return opResult{}, &thingserr.ValidationError{
			Field:   "op",
			Message: fmt.Sprintf("unknown op %q (must be new, update, link, unlink, or delete)", op.op),
		}
	}
}

func (a *applier) applyNew(line applyNewOp) (opResult, error) {
	if line.Ref != "" {
		if err := a.validateRefName(line.Ref); err != nil {
			return opResult{}, err
		}
	}

	params := line.CreateParams
	// Resolve prose file refs first — decode-adjacent, not a domain validator —
	// so the declaration/terminal-message gates below see real content, not the
	// {"@file":...} sentinel: a file resolving to blank text must still trip
	// the declaration gate, exactly as it did when the gate ran on resolved
	// prose in the storage layer.
	if err := db.ResolveCreateProse(&params); err != nil {
		return opResult{}, err
	}
	// Schema-validate the decoded (and now resolved) payload — enum membership,
	// required title, minLength, reserved-property-keys, and
	// the create-path declaration/terminal-message gates — before any domain
	// validator runs (db.CreateThing's remaining checks are the stateful ones
	// a static schema can't express). Shared by both write surfaces that reach
	// this resolver: the singular `things new` command and an apply "new" op.
	if err := schema.Validate("new", params); err != nil {
		return opResult{}, err
	}
	resolved, resolveErr := a.resolveProject()
	if err := stampProvenanceScope(&params, a.prov, resolved, resolveErr); err != nil {
		return opResult{}, err
	}

	thing, err := db.CreateThing(a.conn, params)
	if err != nil {
		return opResult{}, err
	}
	if line.Ref != "" {
		a.refs[line.Ref] = thing.ID
	}
	return opResult{record: thing}, nil
}

func (a *applier) applyUpdate(line applyUpdateOp, raw json.RawMessage) (opResult, error) {
	if line.ID == "" {
		return opResult{}, &thingserr.ValidationError{Field: "id", Message: "required"}
	}
	if err := schema.NormalizeUpdateNulls(raw, &line.UpdateParams); err != nil {
		return opResult{}, err
	}
	// Resolve prose file refs before building the merged document so schema gates
	// see the stored text, not the {"@file":...} sentinel.
	if err := db.ResolveUpdateProse(&line.UpdateParams); err != nil {
		return opResult{}, err
	}
	id, err := a.resolveRef(line.ID)
	if err != nil {
		return opResult{}, err
	}
	// reparent_notes_to is an id position like any other, so a $ref resolves
	// there too.
	if line.ReparentNotesTo != nil {
		dest, err := a.resolveRef(*line.ReparentNotesTo)
		if err != nil {
			return opResult{}, err
		}
		line.ReparentNotesTo = &dest
	}
	// reparent_to is an id position too, so a $ref resolves there — including
	// the empty-string sentinel NormalizeUpdateNulls wrote for an explicit
	// null (unparent): resolveRef passes any non-"$" value through unchanged,
	// so it's a no-op for that case.
	if line.ReparentTo != nil {
		dest, err := a.resolveRef(*line.ReparentTo)
		if err != nil {
			return opResult{}, err
		}
		line.ReparentTo = &dest
	}

	var thing db.Thing
	var outcome db.ClosureOutcome
	err = db.WithTx(a.conn, func() error {
		existing, err := db.GetThingByPrefix(a.conn, id)
		if err != nil {
			return err
		}
		if err := schema.ValidateMergedUpdate(existing, line.UpdateParams); err != nil {
			return err
		}
		thing, outcome, err = db.UpdateLoadedThing(a.conn, existing, line.UpdateParams)
		return err
	})
	if err != nil {
		return opResult{}, err
	}
	return opResult{record: thing, effects: db.EffectsFromClosure(outcome)}, nil
}

func (a *applier) applyEdge(line applyEdgeOp, unlink bool) (opResult, error) {
	if line.Source == "" || line.Target == "" {
		return opResult{}, &thingserr.ValidationError{Message: "source and target required"}
	}
	// Schema-validate the edge type — required, enum membership — before any
	// domain validator runs. link and unlink reflect the same wire shape
	// (opline.LinkLine) but publish distinct commands, so validate against
	// whichever this call is. Self-loop rejection (CreateEdge) stays: it's a
	// cross-field check a static schema can't express.
	cmdName := "link"
	if unlink {
		cmdName = "unlink"
	}
	if err := schema.Validate(cmdName, line.CreateEdgeParams); err != nil {
		return opResult{}, err
	}
	src, err := a.resolveRef(line.Source)
	if err != nil {
		return opResult{}, err
	}
	tgt, err := a.resolveRef(line.Target)
	if err != nil {
		return opResult{}, err
	}
	sThing, tThing, err := resolvePair(a.conn, src, tgt)
	if err != nil {
		return opResult{}, err
	}
	if unlink {
		edge, err := db.DeleteEdge(a.conn, sThing.ID, tThing.ID, db.DeleteEdgeParams{Type: line.Type})
		if err != nil {
			return opResult{}, err
		}
		return opResult{record: edge}, nil
	}
	edge, err := db.CreateEdge(a.conn, sThing.ID, tThing.ID, line.CreateEdgeParams)
	if err != nil {
		return opResult{}, err
	}
	return opResult{record: edge}, nil
}

func (a *applier) applyDelete(line applyDeleteOp) (opResult, error) {
	if line.ID == "" {
		return opResult{}, &thingserr.ValidationError{Field: "id", Message: "required"}
	}
	id, err := a.resolveRef(line.ID)
	if err != nil {
		return opResult{}, err
	}
	existing, err := db.GetThingByPrefix(a.conn, id)
	if err != nil {
		return opResult{}, err
	}
	thing, outcome, err := db.DeleteThing(a.conn, existing.ID)
	if err != nil {
		return opResult{}, err
	}
	return opResult{record: thing, effects: db.EffectsFromClosure(outcome)}, nil
}

// resolveRef substitutes a $handle for the real id it names. A non-$ value is
// returned untouched (a literal id or prefix). Forward and undeclared refs both
// surface here — a ref is in the table only after its declaring op ran.
func (a *applier) resolveRef(s string) (string, error) {
	if !strings.HasPrefix(s, "$") {
		return s, nil
	}
	id, ok := a.refs[s]
	if !ok {
		return "", &thingserr.ValidationError{
			Field:   "ref",
			Message: fmt.Sprintf("unknown ref %q — refs are forward-only and must be declared by an earlier new op", s),
		}
	}
	return id, nil
}

func (a *applier) validateRefName(ref string) error {
	if !strings.HasPrefix(ref, "$") {
		return &thingserr.ValidationError{Field: "ref", Message: fmt.Sprintf("must start with '$' (got %q)", ref)}
	}
	if len(ref) < 2 {
		return &thingserr.ValidationError{Field: "ref", Message: "must name a handle after '$'"}
	}
	if _, dup := a.refs[ref]; dup {
		return &thingserr.ValidationError{Field: "ref", Message: fmt.Sprintf("ref %q already declared", ref)}
	}
	return nil
}

// applyLineErr wraps an op failure with its 1-based position (and op tag when
// known), preserving the inner error's structured code/detail through the
// chain so the CLI's error output stays machine-readable.
func applyLineErr(line int, op string, err error) error {
	if op == "" {
		return fmt.Errorf("op %d: %w", line, err)
	}
	return fmt.Errorf("op %d (%q): %w", line, op, err)
}
