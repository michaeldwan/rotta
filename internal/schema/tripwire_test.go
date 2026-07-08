package schema_test

import (
	"encoding/json"
	"testing"

	"github.com/invopop/jsonschema"
	jsonschemav6 "github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/opline"
	"github.com/michaeldwan/things/internal/schema"
)

// This file is the direct-test replacement for the input- and output-side
// parity tests this package used to carry (retired alongside it, now that
// validation is schema-first and output is struct-reflected): one tripwire
// per Go type that hand-authors a JSONSchema() or JSONSchemaExtend() hook (db.Status,
// db.ThingType, db.EdgeType, db.EffectiveStatus, db.ProseField, db.Effect,
// db.CreateParams, db.UpdateParams, db.Thing, and the internal/opline wire
// types), asserting the hook's schema and the type's real marshaled output
// agree. A hook silently drifting from what reflection alone would produce —
// the class of bug the parity tests used to catch structurally — fails one of
// these instead.

// tripwireReflector is independent of schema.go's unexported package-level
// reflector: this file reflects one component type in isolation (its own
// document, its own compile), not a multi-command published document, so the
// document-level settings schema.go's reflector carries for that job
// (Anonymous, to avoid two branches sharing a Go type colliding on the same
// auto-derived $id within one document) don't apply here. DoNotReference is
// kept so a self-referencing type reflects inline rather than via $defs/$ref,
// matching the published schemas' shape.
var tripwireReflector = &jsonschema.Reflector{DoNotReference: true}

// compileType reflects v with v's own JSONSchema()/JSONSchemaExtend() hook (if
// any) applying as invopop calls it during reflection, then compiles the
// result with jsonschema/v6 — the same two-step pipeline schema.go's
// reflectInput/reflectOp and schema/validate.go's compiled use for the
// published command schemas.
func compileType(t *testing.T, id string, v any) *jsonschemav6.Schema {
	t.Helper()
	s := tripwireReflector.Reflect(v)
	s.ID = jsonschema.ID(id)
	return compileDoc(t, id, s)
}

// compileDoc round-trips s through JSON (the same normalization a loaded
// schema document would undergo) and compiles it with jsonschema/v6.
func compileDoc(t *testing.T, id string, s any) *jsonschemav6.Schema {
	t.Helper()
	b, err := json.Marshal(s)
	require.NoError(t, err)
	var doc any
	require.NoError(t, json.Unmarshal(b, &doc))

	comp := jsonschemav6.NewCompiler()
	require.NoError(t, comp.AddResource(id, doc))
	sch, err := comp.Compile(id)
	require.NoError(t, err)
	return sch
}

func validates(t *testing.T, sch *jsonschemav6.Schema, v any) bool {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	var inst any
	require.NoError(t, json.Unmarshal(b, &inst))
	return sch.Validate(inst) == nil
}

// --- enum types: Status, ThingType, EdgeType, EffectiveStatus -------------

func TestStatusJSONSchemaAgreesWithAccessor(t *testing.T) {
	sch := compileType(t, "https://things.dev/schema/tripwire/status.json", db.Status(""))
	for _, s := range db.AllStatuses() {
		assert.True(t, validates(t, sch, s), "Status(%q) should validate against Status.JSONSchema()", s)
	}
	assert.False(t, validates(t, sch, db.Status("bogus")), "an unknown status must be rejected")
}

func TestThingTypeJSONSchemaAgreesWithAccessor(t *testing.T) {
	sch := compileType(t, "https://things.dev/schema/tripwire/thing_type.json", db.ThingType(""))
	for _, v := range db.ValidThingTypes() {
		assert.True(t, validates(t, sch, db.ThingType(v)), "ThingType(%q) should validate against ThingType.JSONSchema()", v)
	}
	assert.False(t, validates(t, sch, db.ThingType("task")), "a legacy/unknown type must be rejected")
}

func TestEdgeTypeJSONSchemaAgreesWithAccessor(t *testing.T) {
	sch := compileType(t, "https://things.dev/schema/tripwire/edge_type.json", db.EdgeType(""))
	for _, v := range db.ValidEdgeTypes() {
		assert.True(t, validates(t, sch, db.EdgeType(v)), "EdgeType(%q) should validate against EdgeType.JSONSchema()", v)
	}
	assert.False(t, validates(t, sch, db.EdgeType("bogus")), "an unknown edge type must be rejected")
}

func TestEffectiveStatusJSONSchemaAgreesWithAccessor(t *testing.T) {
	sch := compileType(t, "https://things.dev/schema/tripwire/effective_status.json", db.EffectiveStatus(""))
	for _, v := range db.EffectiveStatuses() {
		assert.True(t, validates(t, sch, db.EffectiveStatus(v)), "EffectiveStatus(%q) should validate against EffectiveStatus.JSONSchema()", v)
	}
	assert.False(t, validates(t, sch, db.EffectiveStatus("bogus")), "an unknown effective_status must be rejected")
}

// --- db.ProseField: custom Marshal/UnmarshalJSON + JSONSchema -------------

// TestProseFieldJSONSchemaAgreesWithMarshal proves ProseField.JSONSchema's
// oneOf (plain string | {"@file":...}) accepts exactly the two shapes
// ProseField.MarshalJSON actually produces, and still rejects a malformed
// file-ref object the same way UnmarshalJSON's DisallowUnknownFields would.
func TestProseFieldJSONSchemaAgreesWithMarshal(t *testing.T) {
	sch := compileType(t, "https://things.dev/schema/tripwire/prose_field.json", db.ProseField{})

	literal := db.NewProseLiteral("hello")
	assert.True(t, validates(t, sch, literal), "a literal ProseField must validate")

	var ref db.ProseField
	require.NoError(t, json.Unmarshal([]byte(`{"@file":"body.md"}`), &ref))
	assert.True(t, validates(t, sch, ref), "a file-ref ProseField must validate")

	// A malformed file-ref shape MarshalJSON never produces, but the schema
	// must reject anyway — mirroring UnmarshalJSON's DisallowUnknownFields.
	assert.False(t, validates(t, sch, map[string]any{"@file": "body.md", "extra": true}),
		"an unknown key inside the file-ref object must be rejected")
}

// --- db.Effect: JSONSchemaExtend -------------------------------------------

// TestEffectJSONSchemaAgreesWithConstructors proves Effect.JSONSchemaExtend's
// "record is some object" bound accepts every shape EffectsFromClosure/
// EffectsFromResolutions actually construct (a ClosureDescendant for
// cascaded_descendant/preserved_boundary, the slim id/status ref for
// resolved_evidence).
func TestEffectJSONSchemaAgreesWithConstructors(t *testing.T) {
	sch := compileType(t, "https://things.dev/schema/tripwire/effect.json", db.Effect{})

	outcome := db.ClosureOutcome{
		CascadedDescendants:          []db.ClosureDescendant{{ID: "a", Title: "A", Status: db.StatusCanceled}},
		PreservedBoundaryDescendants: []db.ClosureDescendant{{ID: "b", Title: "B", Status: db.StatusActive}},
		Cascaded:                     []db.CascadedResolution{{ID: "c", Status: db.StatusDone, Reason: "addressed by d"}},
	}
	effects := db.EffectsFromClosure(outcome)
	require.Len(t, effects, 3, "expected one effect per cascade/boundary/resolution entry")
	for _, e := range effects {
		assert.True(t, validates(t, sch, e), "Effect{relation:%s} must validate against Effect's reflected schema", e.Relation)
	}

	// Record isn't over-constrained beyond "an object" — a non-object record
	// must fail.
	assert.False(t, validates(t, sch, db.Effect{Record: "not an object", Relation: "cascaded_descendant"}),
		"a non-object record must be rejected")
}

// TestEffectsScopedToMutationOutputs pins "effects" to the mutation output
// schemas only. effects reports what a write caused (cascaded descendants,
// preserved boundaries, addressed-evidence auto-closes); a read reconstructs no
// mutation, so its output schema must not advertise a field it can never emit.
// The matching cmd-side invariant — `things list --fields effects` is an
// unknown-field error — is pinned in cmd/things's TestEffectsSelectorScope.
func TestEffectsScopedToMutationOutputs(t *testing.T) {
	withEffects := map[string]bool{
		"new": true, "update": true, "delete": true, // thing mutations
		"link": true, "unlink": true, // edge mutations
		"apply": true, // both oneOf branches (thing + edge results)
	}
	for _, c := range schema.Commands() {
		if c.Output == nil {
			continue // query commands with no output payload schema
		}
		assert.Equal(t, withEffects[c.Name], outputAdvertisesEffects(c.Output),
			"command %q output schema effects-advertisement", c.Name)
	}
}

// outputAdvertisesEffects reports whether every object an output schema admits
// carries an "effects" property — the flat object directly, or every branch of a
// oneOf (apply). A partial oneOf (some branches with, some without) reads as
// false, since it would let one op type advertise effects the sibling can't.
func outputAdvertisesEffects(out map[string]any) bool {
	if branches, ok := out["oneOf"].([]any); ok {
		for _, b := range branches {
			if !hasEffectsProperty(b.(map[string]any)) {
				return false
			}
		}
		return len(branches) > 0
	}
	return hasEffectsProperty(out)
}

func hasEffectsProperty(schemaObj map[string]any) bool {
	props, ok := schemaObj["properties"].(map[string]any)
	if !ok {
		return false
	}
	_, ok = props["effects"]
	return ok
}

// --- db.Thing: JSONSchemaExtend (priority bound) ---------------------------

// TestThingJSONSchemaAgreesWithPriorityBound proves Thing.JSONSchemaExtend's
// {-1,0,1} priority bound — the same bound constrainPriority applies on the
// input side — matches what a real persisted Thing can carry.
func TestThingJSONSchemaAgreesWithPriorityBound(t *testing.T) {
	sch := compileType(t, "https://things.dev/schema/tripwire/thing.json", db.Thing{})

	for _, p := range []int{-1, 0, 1} {
		thing := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved, Type: db.ThingTypeWork, Priority: p}
		assert.True(t, validates(t, sch, thing), "priority %d must validate", p)
	}
	thing := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved, Type: db.ThingTypeWork, Priority: 5}
	assert.False(t, validates(t, sch, thing), "an out-of-bound priority must be rejected")
}

// --- db.CreateParams / db.UpdateParams: JSONSchemaExtend + CreatePathGates -

// TestCreateParamsJSONSchemaAgreesWithHandValidators exercises CreateParams'
// hook (ApplyCreateConstraints + CreatePathGates) against the same commands'
// compiled `new` schema, proving the hook's constraints (title pattern,
// priority bound, the declaration/terminal-message gates) accept/reject real
// CreateParams values the way the domain validators they replaced did.
func TestCreateParamsJSONSchemaAgreesWithHandValidators(t *testing.T) {
	valid := db.CreateParams{Title: "x", Type: db.ThingTypeWork}
	require.NoError(t, schema.Validate("new", valid), "a minimal valid create payload must pass")

	badTitle := db.CreateParams{Title: "a\x00b", Type: db.ThingTypeWork}
	assert.Error(t, schema.Validate("new", badTitle), "a control character in title must be rejected")

	twoPriority := 2
	badPriority := db.CreateParams{Title: "x", Type: db.ThingTypeWork, Priority: &twoPriority}
	assert.Error(t, schema.Validate("new", badPriority), "an out-of-bound priority must be rejected")

	undeclaredPlanned := db.CreateParams{Title: "x", Type: db.ThingTypeWork, Status: db.StatusPlanned}
	assert.Error(t, schema.Validate("new", undeclaredPlanned), "planned with no outcome/conditions must trip the declaration gate")

	declaredPlanned := db.CreateParams{Title: "x", Type: db.ThingTypeWork, Status: db.StatusPlanned, Outcome: db.NewProseLiteral("ship it"), Conditions: db.NewProseLiteral("merged")}
	assert.NoError(t, schema.Validate("new", declaredPlanned), "planned with outcome+conditions must pass")

	terminalNoMessage := db.CreateParams{Title: "x", Type: db.ThingTypeWork, Status: db.StatusDone}
	assert.Error(t, schema.Validate("new", terminalNoMessage), "done with no message must trip the terminal-message gate")
}

// TestUpdateParamsJSONSchemaAgreesWithHandValidators exercises UpdateParams'
// hook against the compiled `update` schema. The write path validates the
// merged document against `new`; this schema remains the published patch shape
// and shares the same property-level bounds.
func TestUpdateParamsJSONSchemaAgreesWithHandValidators(t *testing.T) {
	title := ""
	assert.Error(t, schema.Validate("update", db.UpdateParams{Title: &title}),
		"an empty title is rejected on a patch because the merged document would violate the create schema")

	badTitle := "a\x00b"
	assert.Error(t, schema.Validate("update", db.UpdateParams{Title: &badTitle}),
		"a control character in title must be rejected")

	badPriority := 5
	assert.Error(t, schema.Validate("update", db.UpdateParams{Priority: &badPriority}),
		"an out-of-bound priority must be rejected")

	status := db.StatusPlanned
	assert.NoError(t, schema.Validate("update", db.UpdateParams{Status: &status}),
		"cross-field gates are checked after the patch is overlaid onto the stored row")

	for _, field := range []string{"body", "subtype", "outcome", "conditions"} {
		t.Run(field+" null clear", func(t *testing.T) {
			assert.NoError(t, schema.Validate("update", map[string]any{field: nil}),
				"published update schema must allow the null-clear fields the CLI accepts")
		})
	}

	for _, field := range []string{"id", "title", "status", "type", "priority", "message", "properties"} {
		t.Run(field+" null rejected", func(t *testing.T) {
			assert.Error(t, schema.Validate("update", map[string]any{field: nil}),
				"published update schema must still reject null for non-clear fields")
		})
	}
}

// --- internal/opline wire types: JSONSchemaExtend --------------------------

// TestOplineLineTypesJSONSchemaAgreeWithRequiredFields proves the standalone
// command wire types' JSONSchemaExtend (or lack of one — LinkLine's is the
// only one) match what schema.Validate enforces: source/target/id stay
// optional (the standalone commands accept a positional value instead).
func TestOplineLineTypesJSONSchemaAgreeWithRequiredFields(t *testing.T) {
	// LinkLine (link/unlink): type required, source/target optional (the
	// standalone commands accept a positional pair instead).
	assert.NoError(t, schema.Validate("link", opline.LinkLine{Source: "a", Target: "b", CreateEdgeParams: db.CreateEdgeParams{Type: db.EdgeTypeBlocks}}))
	assert.Error(t, schema.Validate("link", opline.LinkLine{Source: "a", Target: "b"}), "missing type must be rejected")

	// UpdateLine (standalone `update`): id may be positional, so it's not
	// required by the schema itself.
	assert.NoError(t, schema.Validate("update", opline.UpdateLine{ID: "x"}), "a bare id patch is legal")

	// DeleteLine (standalone `delete`): same story — id may be positional.
	assert.NoError(t, schema.Validate("delete", opline.DeleteLine{ID: "x"}), "a bare id delete is legal")
	assert.NoError(t, schema.Validate("delete", opline.DeleteLine{}), "id may be omitted (positional fast path)")
}

// TestOplineOpTypesJSONSchemaAgreeWithApplyRequiredFields proves each apply-op
// wrapper type's JSONSchemaExtend override — the stricter required list apply
// needs since it has no positional-argument fast path — matches what the
// compiled `apply` oneOf schema actually enforces. That "apply" schema is the
// one published for external consumers of the NDJSON apply stream (`things
// schema apply`); cmd/things/apply.go itself never calls schema.Validate("apply",
// ...) — it validates each op against the command schema that owns its
// invariants ("new" for new and merged update documents, "link"/"unlink" for
// edges), and delete isn't schema-validated at all (strictDecode's unknown-key
// rejection plus a manual required-id check already cover its trivial payload).
func TestOplineOpTypesJSONSchemaAgreeWithApplyRequiredFields(t *testing.T) {
	applyValid := func(t *testing.T, v any) bool { return schema.Validate("apply", v) == nil }

	// NewOp: op+title required (the create-path gates also apply, covered by
	// TestCreateParamsJSONSchemaAgreesWithHandValidators).
	assert.True(t, applyValid(t, opline.NewOp{Op: "new", CreateParams: db.CreateParams{Title: "x", Type: db.ThingTypeWork}}))
	assert.False(t, applyValid(t, opline.NewOp{Op: "new", CreateParams: db.CreateParams{Type: db.ThingTypeWork}}), "missing title must be rejected")

	// NewOp shadows (doesn't inherit) CreateParams.JSONSchemaExtend, calling
	// db.ApplyCreateConstraints/CreatePathGates directly instead (see the
	// doc comment above) — these rows pin that the property-level
	// constraints and gates actually apply through that direct call, not
	// just the op+title required pair.
	newBadPriority := 2
	assert.False(t, applyValid(t, opline.NewOp{Op: "new", CreateParams: db.CreateParams{Title: "hello\tworld", Type: db.ThingTypeWork}}), "a control character in title must be rejected")
	assert.False(t, applyValid(t, opline.NewOp{Op: "new", CreateParams: db.CreateParams{Title: "x", Type: db.ThingTypeWork, Subtype: "   "}}), "a whitespace-only subtype must be rejected")
	assert.False(t, applyValid(t, opline.NewOp{Op: "new", CreateParams: db.CreateParams{Title: "x", Type: db.ThingTypeWork, Priority: &newBadPriority}}), "an out-of-bound priority must be rejected")
	assert.False(t, applyValid(t, opline.NewOp{Op: "new", CreateParams: db.CreateParams{Title: "x", Type: db.ThingTypeWork, Status: db.StatusPlanned}}), "planned with no outcome/conditions must trip the declaration gate")

	// UpdateOp: op+id required, unlike the standalone command's optional id.
	assert.True(t, applyValid(t, opline.UpdateOp{Op: "update", UpdateLine: opline.UpdateLine{ID: "x"}}))
	assert.False(t, applyValid(t, opline.UpdateOp{Op: "update"}), "missing id must be rejected")
	for _, field := range []string{"body", "subtype", "outcome", "conditions"} {
		assert.True(t, applyValid(t, map[string]any{"op": "update", "id": "x", field: nil}), "apply update must publish the same null-clear schema for %s", field)
	}
	assert.False(t, applyValid(t, map[string]any{"op": "update", "id": "x", "title": nil}), "apply update must still reject required-field nulls")

	// UpdateOp shadows (doesn't inherit) UpdateParams.JSONSchemaExtend,
	// calling db.ApplyUpdateConstraints directly instead — pin that the
	// property-level constraints apply through that direct call too, the
	// same way NewOp's are pinned above.
	updateBadTitle := "bad\nline"
	updateBadPriority := 2
	assert.False(t, applyValid(t, opline.UpdateOp{Op: "update", UpdateLine: opline.UpdateLine{ID: "x", UpdateParams: db.UpdateParams{Title: &updateBadTitle}}}), "a control character in a patched title must be rejected")
	assert.False(t, applyValid(t, opline.UpdateOp{Op: "update", UpdateLine: opline.UpdateLine{ID: "x", UpdateParams: db.UpdateParams{Priority: &updateBadPriority}}}), "an out-of-bound patched priority must be rejected")

	// EdgeOp: op+source+target+type all required, unlike the standalone
	// commands' optional positional-or-payload source/target.
	assert.True(t, applyValid(t, opline.EdgeOp{Op: "link", LinkLine: opline.LinkLine{Source: "a", Target: "b", CreateEdgeParams: db.CreateEdgeParams{Type: db.EdgeTypeBlocks}}}))
	assert.False(t, applyValid(t, opline.EdgeOp{Op: "link", LinkLine: opline.LinkLine{Source: "a"}}), "missing target must be rejected")

	// DeleteOp: op+id required, unlike the standalone command's optional id.
	assert.True(t, applyValid(t, opline.DeleteOp{Op: "delete", DeleteLine: opline.DeleteLine{ID: "x"}}))
	assert.False(t, applyValid(t, opline.DeleteOp{Op: "delete"}), "missing id must be rejected")
}
