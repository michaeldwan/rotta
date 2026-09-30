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
// title's non-empty/control-character bound, the properties-bag column-key
// rejection (formerly rejectColumnProperties,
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
	constrainReparentNotesTo(s)
	constrainReparentTo(s)
	allowNullClears(s, "body", "subtype", "reparent_to")
}

const propertiesBagDescription = `Free-form property bag. Automatically captured location is under filed_from (cwd, worktree, git_dir, git_remote); agent stays top-level. Caller-supplied keys, including filed_from and location keys, are left as written. Keys that name a column (title, status, …) are reserved as top-level fields and rejected here.`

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
const goalsUpdateDescription = `Merge payload reconciled into the thing's live goals: {id, outcome?/verification?/position?} edits that goal in place (a real prose edit reopens it for re-review); no id appends a fresh declared goal; {id, remove:true} tombstones it; {id, stamp:{verdict, description?}} records a verdict, applied after any edit in the same entry so it binds the edit. Goals the payload doesn't name are untouched — omission never deletes. A bare {id} with no other field is an error.`

const reparentNotesToDescription = `Sweep this row's open note descendants onto the named plan, in the same transaction as the rest of the patch — so a close this update also asks for still decides, and a refused close rolls the moves back. The destination must be live, of type "plan", and a child_of ancestor of this row. Each note is unlinked from every parent this row reaches, since those are the edges that refuse the close; it keeps any parent already under the destination (a note shared with a sibling member moves without stopping the run); and it is linked to the destination only when nothing else there still holds it. A note also held by a parent outside the destination's subtree refuses the whole call, naming the note and that parent. So does a note with open non-note work under it: a note carries its subtree, and moving that work would take it out of this close instead of closing it. Null is not accepted — no valid destination is a human's call, not a quiet orphaning. The result's effects name each note moved and the parents removed from it.`

const commentsUpdateDescription = `Remove-only merge payload reconciled into the thing's live comments: each {id, remove:true} tombstones one comment homed on this thing. Comments the payload doesn't name are untouched — omission never deletes. Create comments with the comment operation; editing isn't supported here.`

const reparentToDescription = `Replace every one of this row's own live child_of parents with the named one, in the same transaction as the rest of the patch — so a retype in the same payload is validated on where the row ends up, not an invalid intermediate. Null removes every parent, leaving the row unparented (the inbox, for a note). A parent already named is left untouched rather than unlinked and relinked. The result's effects name each parent removed under relation "removed_parent".`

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

// constrainReparentNotesTo documents the reflected "reparent_notes_to" string
// property. Reflection gives a bare *string no description, and this is the
// field an agent reaches for at the moment a close is refused, so the published
// schema has to say what it does and what it refuses. minLength 1 rejects an
// explicit empty string at the wire. This field is never null-clearable (see
// reparentNotesToDescription), so before this bound an empty string was the
// one way past that: it fell through to GetThingByPrefix and came back as a
// confusing "ambiguous prefix" error instead of a clean rejection here.
func constrainReparentNotesTo(s *jsonschema.Schema) {
	prop, ok := s.Properties.Get("reparent_notes_to")
	if !ok {
		return
	}
	prop.Description = reparentNotesToDescription
	one := uint64(1)
	prop.MinLength = &one
}

// constrainReparentTo documents the reflected "reparent_to" string property.
// Reflection gives a bare *string no description; unlike
// constrainReparentNotesTo, this field also gets allowNullClears treatment
// (called separately in ApplyUpdateConstraints), so its description has to
// cover the null case too. minLength 1 here rejects an explicit empty string
// as its own literal value; allowNullClears (run after this, in
// ApplyUpdateConstraints) still adds its separate {type:"null"} branch on
// top. reparentTo's own "" is an internal sentinel — what NormalizeUpdateNulls
// writes for a real top-level null — and should never be reachable as a
// literal string from the wire: a caller that means "unparent" writes null,
// not "".
func constrainReparentTo(s *jsonschema.Schema) {
	prop, ok := s.Properties.Get("reparent_to")
	if !ok {
		return
	}
	prop.Description = reparentToDescription
	one := uint64(1)
	prop.MinLength = &one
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
