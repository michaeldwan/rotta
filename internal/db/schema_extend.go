package db

import (
	"github.com/invopop/jsonschema"
	orderedmap "github.com/pb33f/ordered-map/v2"
)

// TitlePattern forbids C0, DEL, and C1 control characters, mirroring
// validateTitle (rejectControlChars) for the codepoints expressible in an
// ECMA-262 pattern. Exported so the schema package's hand-authored `comment`
// input schema (title isn't part of a create/update params struct there) can
// reuse the same pattern.
const TitlePattern = `^[^\x00-\x1f\x7f-\x9f]*$`

// NonBlankPattern matches any string containing at least one non-whitespace
// character — the schema analog of strings.TrimSpace(s) != "", so the gates
// treat a whitespace-only string as empty. Exported so the schema package can
// compare a failing pattern's Want against it, to tell a blank-value failure
// apart from other pattern failures (e.g. TitlePattern) when composing the
// agent-facing error message.
const NonBlankPattern = `\S`

// SubtypeValuePattern matches subtype's non-blank bound — empty, or
// containing at least one non-whitespace character — mirroring
// validateSubtype's `subtype == "" || strings.TrimSpace(subtype) != ""`
// check. Unlike NonBlankPattern (which rejects an empty string, for the
// declaration/terminal gates), subtype allows empty explicitly: only an
// explicit whitespace-only value is rejected. Exported so the schema
// package's leafMessage can recognize this pattern's Want and restore
// validateSubtype's "must not be blank" message.
const SubtypeValuePattern = `^$|\S`

// ApplyCreateConstraints patches a reflected create-payload schema with the
// property-level rules struct reflection and tags can't express on their own:
// title's non-empty/control-character bound, priority's {-1,0,1} bound, the
// properties-bag column-key rejection (formerly rejectColumnProperties,
// now schema-only — see ColumnKeys), and the goals-array description
// (create-authoring text; ApplyUpdateConstraints overrides it with the
// merge-by-id text).
// Called from CreateParams.JSONSchemaExtend and, separately, from the apply
// "new" op's JSONSchemaExtend (opline.NewOp) — the op struct declares its own
// JSONSchemaExtend (to add its op-specific required list and the gates),
// which shadows the one Go would otherwise promote from the embedded
// CreateParams, so it must call this directly rather than inherit it.
func ApplyCreateConstraints(s *jsonschema.Schema) {
	constrainTitle(s, true)
	constrainSubtype(s)
	constrainPriority(s)
	constrainPropertiesBag(s, propertiesBagDescription)
	constrainGoals(s, goalsCreateDescription)
}

// ApplyUpdateConstraints starts from the create constraints, then documents
// the update-only null operations. The patch schema allows top-level null only
// for clearable prose/label fields (body, subtype) and allows
// properties.<key>:null as a delete operation, including reserved keys
// that may exist on legacy/external rows. Other top-level nulls, including
// properties:null, are rejected before the merged document is built.
func ApplyUpdateConstraints(s *jsonschema.Schema) {
	ApplyCreateConstraints(s)
	constrainUpdatePropertiesBag(s)
	constrainGoals(s, goalsUpdateDescription)
	constrainComments(s, commentsUpdateDescription)
	allowNullClears(s, "body", "subtype")
}

const propertiesBagDescription = `Free-form property bag. Keys that name a column (title, status, priority, …) are reserved as top-level fields and rejected here.`

// goalsCreateDescription documents the goals array on new/apply's new op:
// fresh authoring, no merge fields.
const goalsCreateDescription = `Goals declared on this thing (outcome fused to verification, 1:1). Goals belong to type "plan" and are what makes a plan pickable: a plan with none reads blocked (reason no_goals) until you declare one. Type, not goals, is what makes a thing work at all — a task carries no goals and is pickable from its position. Each entry authors a fresh goal — id/stamp/remove are merge-only and rejected here. Goals land in payload order unless position is set.`

// goalsUpdateDescription documents the goals array on update/apply's update
// op: overrides goalsCreateDescription (constrainGoals runs a second time in
// ApplyUpdateConstraints, same as the properties bag). A merge payload
// reconciled entry-by-entry into the thing's live goals: match by id to
// edit/remove/stamp in place, omit id to append. Goals the payload doesn't
// name keep their identity, rank, stamps, and approval — omission never
// deletes. A bare {id} with no other field is an error.
const goalsUpdateDescription = `Merge payload reconciled into the thing's live goals: {id, outcome?/verification?/position?/human_checkable?} edits that goal in place (a real prose edit reopens it for re-review; human_checkable changes who judges the goal, not what it demands, so it leaves a standing stamp fresh); no id appends a fresh declared goal; {id, remove:true} tombstones it; {id, stamp:{verdict, note?}} records a verdict, applied after any edit in the same entry so it binds the edit. Goals the payload doesn't name are untouched — omission never deletes. A bare {id} with no other field is an error.`

const commentsUpdateDescription = `Remove-only merge payload reconciled into the thing's live comments: each {id, remove:true} tombstones one comment homed on this thing. Comments the payload doesn't name are untouched — omission never deletes. Create comments with things comment; editing isn't supported here.`

// constrainGoals documents the reflected "goals" array property with desc.
// invopop reflects the []GoalDeclaration/*[]GoalDeclaration field itself with
// no description (Go doc comments aren't reflected); create and update need
// different text since the same GoalDeclaration shape means "author" on one
// and "merge" on the other.
func constrainGoals(s *jsonschema.Schema, desc string) {
	prop, ok := s.Properties.Get("goals")
	if !ok {
		return
	}
	prop.Description = desc
}

func constrainComments(s *jsonschema.Schema, desc string) {
	prop, ok := s.Properties.Get("comments")
	if !ok {
		return
	}
	prop.Description = desc
}

// constrainTitle applies the control-character pattern every title goes
// through (validateTitle/rejectControlChars) and the non-emptiness bound the
// merged-document schema enforces for both create and update.
func constrainTitle(s *jsonschema.Schema, requireNonEmpty bool) {
	prop, ok := s.Properties.Get("title")
	if !ok {
		return
	}
	if requireNonEmpty {
		one := uint64(1)
		prop.MinLength = &one
	}
	prop.Pattern = TitlePattern
}

// constrainSubtype applies validateSubtype's rule — non-blank (empty is
// fine; whitespace-only is not) and no control characters — to the reflected
// "subtype" property, so the published schema advertises exactly what the
// write path accepts. Expressed as two pattern clauses, not minLength: an
// empty subtype must stay valid (clear-to-empty), and the two clauses keep
// the blank and control-character failures distinguishable, matching
// validateSubtype's two distinct messages.
func constrainSubtype(s *jsonschema.Schema) {
	prop, ok := s.Properties.Get("subtype")
	if !ok {
		return
	}
	prop.Type = "string"
	prop.Pattern = ""
	prop.AllOf = []*jsonschema.Schema{
		{Pattern: SubtypeValuePattern},
		{Pattern: TitlePattern},
	}
}

// constrainPriority bounds the reflected "priority" property (a bare *int, so
// invopop reflects it as an unconstrained integer) to the priority column's
// bound — {-1,0,1}, 1 = more important, 0 = normal, -1 = less (formerly
// validatePriority, now schema-only).
func constrainPriority(s *jsonschema.Schema) {
	prop, ok := s.Properties.Get("priority")
	if !ok {
		return
	}
	prop.Type = "integer"
	prop.Enum = []any{-1, 0, 1}
}

// constrainPropertiesBag marks the keys reserved for real columns as
// not-allowed inside the properties bag, and documents the field with desc.
// invopop reflects the bare map[string]json.RawMessage field as an
// unconstrained object; this layers the reserved-key rejection on top.
func constrainPropertiesBag(s *jsonschema.Schema, desc string) {
	prop, ok := s.Properties.Get("properties")
	if !ok {
		return
	}
	prop.Type = "object"
	prop.Description = desc
	prop.AdditionalProperties = jsonschema.TrueSchema
	keys := orderedmap.New[string, *jsonschema.Schema]()
	for _, k := range ColumnKeys() {
		keys.Set(k, jsonschema.FalseSchema)
	}
	prop.Properties = keys
}

func constrainUpdatePropertiesBag(s *jsonschema.Schema) {
	prop, ok := s.Properties.Get("properties")
	if !ok {
		return
	}
	prop.Type = "object"
	prop.Description = propertiesBagDescription + ` On update, a null value deletes that key.`
	prop.AdditionalProperties = jsonschema.TrueSchema
	keys := orderedmap.New[string, *jsonschema.Schema]()
	for _, k := range ColumnKeys() {
		keys.Set(k, &jsonschema.Schema{Type: "null"})
	}
	prop.Properties = keys
}

func allowNullClears(s *jsonschema.Schema, fields ...string) {
	for _, name := range fields {
		prop, ok := s.Properties.Get(name)
		if !ok {
			continue
		}
		allowNull(prop)
	}
}

func allowNull(prop *jsonschema.Schema) {
	if len(prop.OneOf) > 0 {
		prop.OneOf = append(prop.OneOf, &jsonschema.Schema{Type: "null"})
		return
	}
	original := *prop
	*prop = jsonschema.Schema{OneOf: []*jsonschema.Schema{
		&original,
		{Type: "null"},
	}}
}

// JSONSchemaExtend bounds Thing's reflected Priority property to the same
// {-1,0,1} range constrainPriority applies on the input side. Reflection
// alone reflects the bare int field as an unconstrained integer. Applies
// wherever Thing is reflected, including embedded in ThingResult — invopop
// promotes an embedded type's JSONSchemaExtend unless the outer type defines
// its own (see ApplyCreateConstraints' doc for the shadowing case).
func (Thing) JSONSchemaExtend(s *jsonschema.Schema) {
	constrainPriority(s)
}

// CreatePathGates returns the cross-field rules the merged-document schema can
// express. Only the terminal-message gate (message required to land terminal)
// remains: the old declaration gate (a post-open status needs a declared
// goal) was retired with the planned/submitted statuses themselves (migration
// 031) — actionability is derived from the authored type (migration 040), so
// there is no status to gate.
func CreatePathGates() []*jsonschema.Schema {
	return []*jsonschema.Schema{terminalMessageGate()}
}

func terminalMessageGate() *jsonschema.Schema {
	statusIn := orderedmap.New[string, *jsonschema.Schema]()
	statusIn.Set("status", &jsonschema.Schema{Enum: stringsToEnum(TerminalStatuses())})
	then := orderedmap.New[string, *jsonschema.Schema]()
	then.Set("message", &jsonschema.Schema{Type: "string", Pattern: NonBlankPattern})
	return &jsonschema.Schema{
		If: &jsonschema.Schema{
			Properties: statusIn,
			Required:   []string{"status"},
		},
		Then: &jsonschema.Schema{
			Properties: then,
			Required:   []string{"message"},
		},
	}
}
