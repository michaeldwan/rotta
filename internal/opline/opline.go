// Package opline defines the wire shapes a mutation command decodes: an id or
// source/target alongside the db package's params struct, for the commands
// (update/link/unlink/delete) whose payload needs more than the bare params
// struct. They live in their own package — not cmd/things, which is package
// main and so can't be imported by internal/schema — so the schema reflector
// can reflect the exact types the CLI decodes into, both for the standalone
// command and for the matching op in an `apply` batch.
//
// Each Op type additionally wraps its Line/params type with the op tag (and,
// for `new`, a $ref handle) `things apply` reads from the JSON Lines stream.
// Unlike the standalone commands, apply has no positional-argument fast path,
// so id/source/target must be required in the payload there even though the
// standalone Line types leave them optional — hence the JSONSchemaExtend
// override on every Op type.
package opline

import (
	"github.com/invopop/jsonschema"

	"github.com/michaeldwan/things/internal/db"
)

// UpdateLine is the payload `things update` decodes: db.UpdateParams' patch
// fields plus the id (of which the standalone command's positional id is an
// alternative source).
type UpdateLine struct {
	ID string `json:"id,omitempty"`
	db.UpdateParams
}

// LinkLine is the payload `things link`/`things unlink` decode: source/target
// (of which the standalone commands' positional pair is an alternative
// source) plus the edge type.
type LinkLine struct {
	Source string `json:"source,omitempty"`
	Target string `json:"target,omitempty"`
	db.CreateEdgeParams
}

// JSONSchemaExtend requires type; source/target stay optional (the standalone
// commands' positional pair is a valid alternative).
func (LinkLine) JSONSchemaExtend(s *jsonschema.Schema) {
	s.Required = []string{"type"}
}

// DeleteLine is the payload `things delete` decodes: just the id (of which
// the standalone command's positional id is an alternative source).
type DeleteLine struct {
	ID string `json:"id,omitempty"`
}

// NewOp is a `new` op in an apply batch: the op tag, an optional $ref handle,
// and the same payload `things new` accepts.
type NewOp struct {
	Op  string `json:"op"`
	Ref string `json:"ref,omitempty"`
	db.CreateParams
}

// JSONSchemaExtend applies the same property-level constraints and
// create-path gates as db.CreateParams.JSONSchemaExtend, plus the $ref-handle
// description/pattern and the op+title required pair. CreateParams' own
// method isn't inherited here: Go promotes an embedded field's methods only
// when the embedding type doesn't declare its own method of that name: NewOp
// declares its own JSONSchemaExtend (to add the op-specific required list and
// gates), which shadows the one promoted from CreateParams — so it has to
// call ApplyCreateConstraints/CreatePathGates directly rather than inherit
// them.
func (NewOp) JSONSchemaExtend(s *jsonschema.Schema) {
	db.ApplyCreateConstraints(s)
	if ref, ok := s.Properties.Get("ref"); ok {
		ref.Pattern = `^\$.+`
		ref.Description = "Optional handle, e.g. $plan, usable as an id in any later op."
	}
	s.Required = []string{"op", "title"}
	s.AllOf = db.CreatePathGates()
}

// UpdateOp is an `update` op in an apply batch: the op tag plus UpdateLine.
type UpdateOp struct {
	Op string `json:"op"`
	UpdateLine
}

// JSONSchemaExtend applies db.UpdateParams' property-level constraints —
// shadowing (not inheriting) the one promoted from UpdateParams, same reason
// as NewOp.JSONSchemaExtend — and requires id, unlike the standalone
// command's optional (positional-or-payload) id.
func (UpdateOp) JSONSchemaExtend(s *jsonschema.Schema) {
	db.ApplyUpdateConstraints(s)
	s.Required = []string{"op", "id"}
}

// EdgeOp backs a `link`/`unlink` op in an apply batch: the op tag plus
// LinkLine.
type EdgeOp struct {
	Op string `json:"op"`
	LinkLine
}

// JSONSchemaExtend requires source/target, unlike the standalone commands'
// optional (positional-or-payload) pair.
func (EdgeOp) JSONSchemaExtend(s *jsonschema.Schema) {
	s.Required = []string{"op", "source", "target", "type"}
}

// DeleteOp is a `delete` op in an apply batch: the op tag plus DeleteLine.
type DeleteOp struct {
	Op string `json:"op"`
	DeleteLine
}

// JSONSchemaExtend requires id: apply has no positional-id fast path, unlike
// standalone `things delete`.
func (DeleteOp) JSONSchemaExtend(s *jsonschema.Schema) {
	s.Required = []string{"op", "id"}
}
