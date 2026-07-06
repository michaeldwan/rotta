package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
	"github.com/michaeldwan/things/internal/thingserr"
)

// ApplyCmd runs a batch of op-tagged operations in ONE transaction.
//
// Input is NDJSON (or pretty-printed JSON), one op per value:
//
//	{"op":"new",    "ref":"$plan", "title":"...", "type":"work", ...}
//	{"op":"update", "id":"$plan",  "status":"active", ...}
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
// success, per-op results stream as NDJSON aligned 1:1 with the input, with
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

// applyNewOp is a `new` op: the op tag, an optional ref handle, and the same
// create payload `things new` accepts.
type applyNewOp struct {
	Op  string `json:"op"`
	Ref string `json:"ref,omitempty"`
	db.CreateParams
}

// applyUpdateOp is an `update` op: the op tag plus `things update`'s payload
// (id + partial fields). The id may be a $ref.
type applyUpdateOp struct {
	Op string `json:"op"`
	updateLine
}

// applyEdgeOp backs both `link` and `unlink`: the op tag plus `things link`'s
// payload (source/target + edge fields). source/target may be $refs.
type applyEdgeOp struct {
	Op string `json:"op"`
	linkLine
}

// applyDeleteOp is a `delete` op: the op tag plus `things delete`'s payload (id
// + optional per-op cascade). The id may be a $ref. Mirrors standalone
// `things delete` — same DeleteThing call, same guard/cascade rule, same
// pre-deletion snapshot result — except there is no invocation-level --cascade
// fallback inside apply: each delete op carries its own cascade or none.
type applyDeleteOp struct {
	Op string `json:"op"`
	deleteLine
}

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

	prov := provenance.Detect(provenance.Env{})
	resolved, resolveErr := project.Resolve(project.Env{})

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

	a := &applier{conn: conn, refs: map[string]string{}, prov: prov, resolved: resolved, resolveErr: resolveErr}
	results := make([]any, len(ops))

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

	enc := json.NewEncoder(os.Stdout)
	failed := 0
	for i, r := range results {
		if emitApplyResult(enc, r, sels, ops[i].raw) {
			failed++
		}
	}
	if failed > 0 {
		return errSilentExit
	}
	return nil
}

// emitApplyResult writes one op result, projected by its actual result type.
// Each type routes through the shared projectRecord helper (via emitProjected)
// using its own result type's selector — a thing op through sels.thing, an edge
// op through sels.edge. An omitted --fields projects each op to its result
// type's working view (see resolveApplySelectors), matching the singular
// mutation-output contract. Returns true iff a line error was written,
// mirroring emitProjected/emitEach, so Run can track a failed count and exit
// non-zero like every other stream command instead of silently succeeding on a
// projection failure.
func emitApplyResult(enc *json.Encoder, r any, sels applySelectors, raw []byte) bool {
	switch v := r.(type) {
	case applyClosureResult:
		return emitClosureResult(enc, v.thing, v.outcome, sels.thing, raw)
	case applyEdgeResult:
		return emitEdgeCascade(enc, v.edge, v.cascaded, sels.edge, raw)
	case db.Thing:
		return emitProjected(enc, v, sels.thing, raw)
	case db.Edge:
		return emitProjected(enc, v, sels.edge, raw)
	default:
		_ = enc.Encode(r)
		return false
	}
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
		var env applyEnvelope
		if err := json.Unmarshal(raw, &env); err != nil {
			return nil, applyLineErr(len(ops)+1, "", &thingserr.InvalidJSONError{Detail: err.Error()})
		}
		ops = append(ops, applyRawOp{op: env.Op, raw: raw})
	}
	return ops, nil
}

// applier carries the batch-wide state threaded through every op: the $ref
// table being built up, and the provenance/project stamping a `new` op needs.
type applier struct {
	conn       *sqlite.Conn
	refs       map[string]string
	prov       map[string]json.RawMessage
	resolved   project.Resolution
	resolveErr error
}

func (a *applier) apply(op applyRawOp) (any, error) {
	switch op.op {
	case "new":
		var line applyNewOp
		if err := strictDecode(op.raw, &line); err != nil {
			return nil, err
		}
		return a.applyNew(line)
	case "update":
		var line applyUpdateOp
		if err := strictDecode(op.raw, &line); err != nil {
			return nil, err
		}
		return a.applyUpdate(line)
	case "link", "unlink":
		var line applyEdgeOp
		if err := strictDecode(op.raw, &line); err != nil {
			return nil, err
		}
		return a.applyEdge(line, op.op == "unlink")
	case "delete":
		var line applyDeleteOp
		if err := strictDecode(op.raw, &line); err != nil {
			return nil, err
		}
		return a.applyDelete(line)
	case "":
		return nil, &thingserr.ValidationError{Field: "op", Message: "required"}
	default:
		return nil, &thingserr.ValidationError{
			Field:   "op",
			Message: fmt.Sprintf("unknown op %q (must be new, update, link, unlink, or delete)", op.op),
		}
	}
}

func (a *applier) applyNew(line applyNewOp) (any, error) {
	if line.Ref != "" {
		if err := a.validateRefName(line.Ref); err != nil {
			return nil, err
		}
	}

	params := line.CreateParams
	if err := db.ResolveCreateProse(&params); err != nil {
		return nil, err
	}
	if err := stampProvenanceScope(&params, a.prov, a.resolved, a.resolveErr); err != nil {
		return nil, err
	}

	thing, err := db.CreateThing(a.conn, params)
	if err != nil {
		return nil, err
	}
	if line.Ref != "" {
		a.refs[line.Ref] = thing.ID
	}
	return thing, nil
}

func (a *applier) applyUpdate(line applyUpdateOp) (any, error) {
	if line.ID == "" {
		return nil, &thingserr.ValidationError{Field: "id", Message: "required"}
	}
	id, err := a.resolveRef(line.ID)
	if err != nil {
		return nil, err
	}
	existing, err := db.GetThingByPrefix(a.conn, id)
	if err != nil {
		return nil, err
	}
	if err := db.ResolveUpdateProse(&line.UpdateParams); err != nil {
		return nil, err
	}
	thing, outcome, err := db.UpdateThing(a.conn, existing.ID, line.UpdateParams)
	if err != nil {
		return nil, err
	}
	return applyClosureResult{thing: thing, outcome: outcome}, nil
}

// applyClosureResult carries a thing plus the parent-closure operation metadata
// (cancel-cascade for update, delete-cascade for delete), so emitApplyResult
// surfaces the cascaded/preserved arrays the same way the standalone commands do.
// Both the update and delete ops produce it — the metadata shape is identical.
type applyClosureResult struct {
	thing   db.Thing
	outcome db.ClosureOutcome
}

func (a *applier) applyEdge(line applyEdgeOp, unlink bool) (any, error) {
	if line.Source == "" || line.Target == "" {
		return nil, &thingserr.ValidationError{Message: "source and target required"}
	}
	src, err := a.resolveRef(line.Source)
	if err != nil {
		return nil, err
	}
	tgt, err := a.resolveRef(line.Target)
	if err != nil {
		return nil, err
	}
	sThing, tThing, err := resolvePair(a.conn, src, tgt)
	if err != nil {
		return nil, err
	}
	if unlink {
		if line.Type == "" {
			return nil, &thingserr.ValidationError{Field: "type", Message: "required"}
		}
		return db.DeleteEdge(a.conn, sThing.ID, tThing.ID, db.DeleteEdgeParams{Type: line.Type})
	}
	edge, cascaded, err := db.CreateEdge(a.conn, sThing.ID, tThing.ID, line.CreateEdgeParams)
	if err != nil {
		return nil, err
	}
	return applyEdgeResult{edge: edge, cascaded: cascaded}, nil
}

// applyEdgeResult carries a created edge plus the evidence its addressed-evidence
// cascade auto-closed, so emitApplyResult surfaces the `cascaded` array a link op
// produces the same way standalone `things link` does. Only the link op produces
// it; unlink returns a bare db.Edge.
type applyEdgeResult struct {
	edge     db.Edge
	cascaded []db.CascadedResolution
}

func (a *applier) applyDelete(line applyDeleteOp) (any, error) {
	if line.ID == "" {
		return nil, &thingserr.ValidationError{Field: "id", Message: "required"}
	}
	id, err := a.resolveRef(line.ID)
	if err != nil {
		return nil, err
	}
	existing, err := db.GetThingByPrefix(a.conn, id)
	if err != nil {
		return nil, err
	}
	// No invocation-level fallback in apply: the op's own cascade decides, absent
	// is false. resolveCascade's flag/line reconciliation is a standalone-delete
	// concern only.
	cascade := line.Cascade != nil && *line.Cascade
	thing, outcome, err := db.DeleteThing(a.conn, existing.ID, cascade)
	if err != nil {
		return nil, err
	}
	return applyClosureResult{thing: thing, outcome: outcome}, nil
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
