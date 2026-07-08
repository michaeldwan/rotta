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
// title's non-empty/control-character bound, priority's {-1,0,1} bound, and
// the properties-bag reserved-key rejection (formerly rejectColumnProperties,
// now schema-only — see ReservedPropertyKeys).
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
}

// ApplyUpdateConstraints starts from the create constraints, then documents
// the update-only null operations. The patch schema allows top-level null only
// for clearable prose/label fields (body, subtype, outcome, conditions) and
// allows properties.<key>:null as a delete operation, including reserved keys
// that may exist on legacy/external rows. Other top-level nulls, including
// properties:null, are rejected before the merged document is built.
func ApplyUpdateConstraints(s *jsonschema.Schema) {
	ApplyCreateConstraints(s)
	constrainUpdatePropertiesBag(s)
	allowNullClears(s, "body", "subtype", "outcome", "conditions")
}

const propertiesBagDescription = `Free-form property bag. Keys that name a column (title, status, priority, …) plus the deprecated "kind" are reserved as top-level fields and rejected here.`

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

// constrainPropertiesBag marks the keys reserved for real columns (plus
// deprecated aliases, from ReservedPropertyKeys) as not-allowed inside the
// properties bag, and documents the field with desc.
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
	for _, k := range ReservedPropertyKeys() {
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
	for _, k := range ReservedPropertyKeys() {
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

// CreatePathGates returns the two cross-field rules the merged-document schema
// can express — declaration (outcome+conditions required to enter a
// post-observed status) and terminal-message (message required to land
// terminal) — as an allOf.
func CreatePathGates() []*jsonschema.Schema {
	return []*jsonschema.Schema{declarationGate(), terminalMessageGate()}
}

func declarationGate() *jsonschema.Schema {
	statusIn := orderedmap.New[string, *jsonschema.Schema]()
	statusIn.Set("status", &jsonschema.Schema{Enum: stringsToEnum(StatusesRequiringDeclaration())})
	then := orderedmap.New[string, *jsonschema.Schema]()
	then.Set("outcome", nonEmptyProseOrFileSchema())
	then.Set("conditions", nonEmptyProseOrFileSchema())
	return &jsonschema.Schema{
		If: &jsonschema.Schema{
			Properties: statusIn,
			Required:   []string{"status"},
		},
		Then: &jsonschema.Schema{
			Properties: then,
			Required:   []string{"outcome", "conditions"},
		},
	}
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

// nonEmptyProseOrFileSchema is the declaration gate's stricter outcome/
// conditions shape: a non-whitespace-only string, or the {"@file": path}
// sentinel (whose non-emptiness ResolveProse enforces when the file is read).
// Distinct from ProseField.JSONSchema's permissive string branch, which
// allows an empty literal outside the gate.
func nonEmptyProseOrFileSchema() *jsonschema.Schema {
	return &jsonschema.Schema{
		OneOf: []*jsonschema.Schema{
			{Type: "string", Pattern: NonBlankPattern},
			fileRefSchema(),
		},
	}
}
