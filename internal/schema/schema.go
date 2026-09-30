// Package schema emits JSON Schema (draft 2020-12) for every things command's
// input payload and output line shape. The schemas are the agent-facing
// self-documentation and validation surface, and the substrate any future
// surface (MCP, code-mode) compiles from.
//
// The new/update/link/unlink/delete/apply input schemas are reflected via
// invopop/jsonschema from the real input structs (db.CreateParams,
// db.UpdateParams, db.CreateEdgeParams, and the internal/opline wire shapes
// apply's ops and the standalone update/link/delete commands decode into) —
// see those types' JSONSchema()/JSONSchemaExtend() methods for the semantic
// layer: dynamic enums sourced from the db package's exported accessors (so a
// new status or edge type flows into the schemas without a second edit), the
// prose oneOf (string | {"@file":...}), the create-path terminal-message gate,
// and the property-level bounds (title and the properties-bag reserved keys)
// reflection alone can't express. comment/list stay hand-authored
// below, unchanged.
//
// Rules a static schema cannot express are documented inline and left to the
// CLI: title control-character scanning beyond the BMP, edge self-loop
// rejection (value equality across two fields), cycle detection, and $ref
// resolution in apply (stateful/runtime). Updates are overlaid onto the stored
// row and the merged document is validated against the same schema as create,
// so cross-field gates live in one place.
package schema

import (
	"encoding/json"
	"maps"
	"sync"

	"github.com/invopop/jsonschema"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/opline"
)

// reflector is the shared invopop/jsonschema reflector for every reflected
// input schema. DoNotReference inlines every type fully (no $defs/$ref):
// simpler and more readable for a self-documentation endpoint than a
// definitions map, at the cost of repeating shared types (Status, ProseField,
// …) inline wherever they appear.
var reflector = &jsonschema.Reflector{
	DoNotReference: true,
	// Anonymous suppresses invopop's default of stamping every reflected root
	// with a $id derived from the Go package path — reflectInput sets the
	// real $id itself, and an apply oneOf branch (reflectOp) carries none. Left
	// on, two branches reflected from the same Go type (EdgeOp, for both link
	// and unlink) would collide on the same auto-derived $id.
	Anonymous: true,
}

// reflectInput reflects v as a standalone command's root input schema: full
// $id and description, draft-2020-12 dialect (invopop's default matches
// Dialect).
func reflectInput(id, desc string, v any) map[string]any {
	s := reflector.Reflect(v)
	s.ID = jsonschema.ID(id)
	s.Description = desc
	return toMap(s)
}

// reflectOp reflects v as one branch of apply's oneOf: no standalone $id or
// description (apply's top-level schema carries those), and no per-branch
// $schema — reflector.Reflect stamps that on every root call, but only the
// enclosing apply document should declare the dialect.
func reflectOp(v any) map[string]any {
	s := reflector.Reflect(v)
	s.Version = ""
	return toMap(s)
}

// toMap converts a reflected *jsonschema.Schema to the map[string]any Command
// carries, round-tripping through its custom MarshalJSON.
func toMap(s *jsonschema.Schema) map[string]any {
	b, err := json.Marshal(s)
	if err != nil {
		panic(err) // reflection-time only: never driven by user input
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		panic(err)
	}
	return m
}

// withOpConst pins one apply oneOf branch's "op" property to a const value —
// the discriminator oneOf needs, since every op struct declares Op as a plain
// string (the same Go type backs multiple op consts, e.g. EdgeOp for both
// link and unlink).
func withOpConst(m map[string]any, op string) map[string]any {
	props, _ := m["properties"].(map[string]any)
	props["op"] = map[string]any{"const": op}
	return m
}

// Dialect is the JSON Schema dialect every emitted schema declares.
const Dialect = "https://json-schema.org/draft/2020-12/schema"

// Command is one command's published input/output schema pair.
type Command struct {
	Name        string `json:"command"`
	Description string `json:"description"`
	// Input is the JSON Schema for the command's payload, or nil for
	// query-only commands that take no JSON body.
	Input map[string]any `json:"input,omitempty"`
	// Output is the JSON Schema for one output line (JSON Lines commands emit one
	// such value per line).
	Output map[string]any `json:"output,omitempty"`
}

var commandsCache struct {
	once   sync.Once
	list   []Command
	byName map[string]Command
}

// Commands returns every command's schema, in a stable order.
func Commands() []Command {
	initCommands()
	return commandsCache.list
}

// For returns the schema for a single command by name.
func For(name string) (Command, bool) {
	initCommands()
	c, ok := commandsCache.byName[name]
	return c, ok
}

func initCommands() {
	commandsCache.once.Do(func() {
		commandsCache.list = []Command{
			newCmd(),
			commentCmd(),
			showCmd(),
			listCmd(),
			updateCmd(),
			deleteCmd(),
			linkCmd(),
			unlinkCmd(),
			applyCmd(),
			treeCmd(),
			readyCmd(),
			claimCmd(),
			releaseCmd(),
			schemaCmd(),
		}
		commandsCache.byName = make(map[string]Command, len(commandsCache.list))
		for _, c := range commandsCache.list {
			commandsCache.byName[c.Name] = c
		}
	})
}

// Names returns the command names in stable order, for error messages.
func Names() []string {
	cmds := Commands()
	out := make([]string, len(cmds))
	for i, c := range cmds {
		out[i] = c.Name
	}
	return out
}

// Index returns the full document emitted by `things schema` with no argument:
// every command's schema keyed by name.
func Index() map[string]any {
	commands := map[string]any{}
	for _, c := range Commands() {
		commands[c.Name] = c
	}
	return map[string]any{
		"$schema":     Dialect,
		"title":       "things command schemas",
		"description": "JSON Schema (draft 2020-12) for each command's input payload and output line shape. Run `things schema <command>` for one.",
		"commands":    commands,
	}
}

// --- small schema constructors -------------------------------------------

func strSchema() map[string]any { return map[string]any{"type": "string"} }

func boolSchema() map[string]any { return map[string]any{"type": "boolean"} }

func fileRefSchema() map[string]any {
	return map[string]any{
		"type":                 "object",
		"description":          db.FileRefSchemaDescription,
		"additionalProperties": false,
		"properties": map[string]any{
			"@file": map[string]any{"type": "string", "minLength": 1},
		},
		"required": []any{"@file"},
	}
}

func proseFieldSchema() map[string]any {
	return map[string]any{
		"oneOf": []any{
			strSchema(),
			fileRefSchema(),
		},
	}
}

func enumSchema(vals []string) map[string]any {
	out := make([]any, len(vals))
	for i, v := range vals {
		out[i] = v
	}
	return map[string]any{"type": "string", "enum": out}
}

// rootObject wraps a property set into a draft-2020-12 root schema with an $id,
// strict additional-property rejection, and any cross-field allOf clauses.
func rootObject(id, desc string, props map[string]any, required []string, allOf []any) map[string]any {
	s := map[string]any{
		"$schema":              Dialect,
		"$id":                  id,
		"type":                 "object",
		"additionalProperties": false,
		"properties":           props,
	}
	if desc != "" {
		s["description"] = desc
	}
	if len(required) > 0 {
		s["required"] = toAny(required)
	}
	if len(allOf) > 0 {
		s["allOf"] = allOf
	}
	return s
}

func toAny(ss []string) []any {
	out := make([]any, len(ss))
	for i, s := range ss {
		out[i] = s
	}
	return out
}

// --- shared cross-field clauses (create path) -----------------------------
//
// The create-path terminal-message gate now lives in db.CreatePathGates, as the
// reflected new/apply-new-op schemas' allOf. Only comment (hand-authored below,
// unrelated to that gate) and output schemas still use the small constructors
// above.

// --- output shapes --------------------------------------------------------

func edgeRefSchema() map[string]any {
	return map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"id":         strSchema(),
			"title":      strSchema(),
			"status":     strSchema(),
			"updated_at": strSchema(),
			"updated_by": strSchema(),
		},
	}
}

// effectRefSchema describes one entry of a mutation's effects list, reflected
// from db.Effect itself (db.Effect.JSONSchemaExtend bounds Record to "some
// object" — the list is meant to carry structurally different records per
// relation, so it's left open rather than over-constrained further).
func effectRefSchema() map[string]any {
	return reflectOp(db.Effect{})
}

// effectsField is the uniform secondary-effect list a thing mutation returns
// alongside its primary record — cancel-cascade descendants and preserved
// boundaries, distinguished by relation.
func effectsField() map[string]any {
	return map[string]any{
		"type":  "array",
		"items": effectRefSchema(),
	}
}

// thingProperties is the base property set of a thing as a read command emits
// it, reflected from db.Thing itself via invopop (enums sourced from the db
// accessors through Status/EdgeType/Frontier's JSONSchema() methods). No
// "effects": a read reconstructs no mutation, so it can emit no secondary-effect
// list — that field belongs only to thingResultProperties below. Query commands
// project a subset via --fields, so output schemas mark nothing required and
// reuse this set as-is (the root "required" invopop derives from db.Thing's
// non-omitempty tags is never surfaced — only the properties map is used, never
// the enclosing schema).
func thingProperties() map[string]any {
	return reflectOp(db.Thing{})["properties"].(map[string]any)
}

// thingResultProperties is thingProperties plus "effects" — the shape a thing
// mutation (new/update/delete, and apply's thing ops) returns: a db.ThingResult,
// a db.Thing embedded alongside its secondary-effect list. effects is not a
// db.Thing column (only a mutation result carries it), so reflection can't
// surface it; it's hand-added here, the one place a mutation-result field is
// grafted onto the base thing shape.
func thingResultProperties() map[string]any {
	props := thingProperties()
	props["effects"] = effectsField()
	return props
}

// ThingPropertyNames returns thingProperties()'s key set — every db.Thing
// field's JSON name (no "effects"). cmd/things's read --fields AllowSet
// (thingAllowed) derives its Top membership from this, so a new db.Thing field
// surfaces in both the read output schema and --fields selectability from one
// edit.
func ThingPropertyNames() []string {
	return propertyNames(thingProperties())
}

// ThingResultPropertyNames returns thingResultProperties()'s key set — every
// db.Thing field plus "effects". cmd/things's mutation --fields AllowSet
// (mutationThingAllowed) derives its Top membership from this, so a new
// mutation-result field surfaces in both the mutation output schema and
// --fields selectability from one edit.
func ThingResultPropertyNames() []string {
	return propertyNames(thingResultProperties())
}

func propertyNames(props map[string]any) []string {
	names := make([]string, 0, len(props))
	for k := range props {
		names = append(names, k)
	}
	return names
}

// thingSchema wraps a properties map in the standard closed-object output
// envelope thingOutput and thingResultOutput share.
func thingSchema(id, desc string, props map[string]any) map[string]any {
	return map[string]any{
		"$schema":              Dialect,
		"$id":                  id,
		"description":          desc,
		"type":                 "object",
		"additionalProperties": false,
		"properties":           props,
	}
}

// thingOutput builds a read command's thing output schema — base thing fields
// only, no effects. extra folds in a command's synthetic read fields (show's
// comments/inherited_context/siblings, ready's unblocks).
func thingOutput(id, desc string, extra map[string]any) map[string]any {
	props := thingProperties()
	maps.Copy(props, extra)
	return thingSchema(id, desc, props)
}

// thingResultOutput builds a thing mutation's output schema — base thing fields
// plus effects, the shape new/update/delete and apply's thing ops return.
func thingResultOutput(id, desc string) map[string]any {
	return thingSchema(id, desc, thingResultProperties())
}

func edgeOutput(id, desc string) map[string]any {
	return map[string]any{
		"$schema":              Dialect,
		"$id":                  id,
		"description":          desc,
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"source_id":  strSchema(),
			"target_id":  strSchema(),
			"type":       enumSchema(db.ValidEdgeTypes()),
			"created_at": strSchema(),
			"created_by": strSchema(),
			"updated_at": strSchema(),
			"updated_by": strSchema(),
		},
	}
}

// --- per-command schemas --------------------------------------------------

func newCmd() Command {
	input := reflectInput(
		"https://things.dev/schema/new/input.json",
		"Input for `new`. Creates work only; title is required. Comments are captured with `comment`. status defaults to open.",
		db.CreateParams{},
	)
	return Command{
		Name:        "new",
		Description: "Create a new work thing.",
		Input:       input,
		Output:      thingResultOutput("https://things.dev/schema/thing.json", "The created thing — projected to the selected fields, the working view when fields is omitted."),
	}
}

// commentCmd schema describes the `things comment` payload. Its body carries
// the content. status/outcome/subtype/message are absent by design — a
// comment is complete when written — and additionalProperties:false rejects
// them. A single positional id (argv, not payload) homes the comment on that
// thing; a comment must have a home.
func commentCmd() Command {
	input := rootObject(
		"https://things.dev/schema/comment/input.json",
		"Input for `comment`. The body carries its content; an optional title labels it. The comment is homed on the thing its id names — a comment must have a home. No status/outcome/subtype/message — a comment is complete when written.",
		map[string]any{
			"title": map[string]any{"type": "string", "pattern": db.TitlePattern},
			"body":  proseFieldSchema(),
		},
		nil,
		nil,
	)
	return Command{
		Name:        "comment",
		Description: "Capture a comment homed on a thing.",
		Input:       input,
		Output:      commentOutput(),
	}
}

// commentOutput describes a row of the standalone comments table — a comment is
// not a things row. thing_id is its single, mandatory home; a comment's scope is
// the owning thing's, derived on read, never stored. Provenance
// (created_by/session) and timestamps are typed columns.
func commentOutput() map[string]any {
	return map[string]any{
		"$schema":              Dialect,
		"$id":                  "https://things.dev/schema/comment/output.json",
		"description":          "The created comment, a row in the standalone comments table — projected to the selected fields, a trimmed default when fields is omitted.",
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"id":         strSchema(),
			"thing_id":   strSchema(),
			"title":      strSchema(),
			"body":       strSchema(),
			"created_at": strSchema(),
			"created_by": strSchema(),
			"session":    strSchema(),
			"updated_at": strSchema(),
			"updated_by": strSchema(),
		},
	}
}

func updateCmd() Command {
	input := reflectInput(
		"https://things.dev/schema/update/input.json",
		"Input for `update`. Every field but id is optional (a patch). The patch is overlaid onto the stored row and the merged document validated against the `new` input schema, so cross-field gates and required-field checks are shared with create.",
		opline.UpdateLine{},
	)
	return Command{
		Name:        "update",
		Description: "Update a thing.",
		Input:       input,
		Output:      thingResultOutput("https://things.dev/schema/thing.json", "The updated thing — projected to the selected fields, the working view when fields is omitted."),
	}
}

func deleteCmd() Command {
	input := reflectInput(
		"https://things.dev/schema/delete/input.json",
		"Input for `delete`. Delete locally tombstones the thing and the rows it owns (properties, comments, incident edges) and cascades by default over the exclusively-owned child_of subtree (boundary descendants held by an outside parent are preserved). Distinct from status:canceled, which stays visible and queryable.",
		opline.DeleteLine{},
	)
	return Command{
		Name:        "delete",
		Description: "Delete a thing and locally tombstone the rows it owns.",
		Input:       input,
		Output:      thingResultOutput("https://things.dev/schema/thing.json", "The deleted thing, a pre-deletion snapshot — projected to the selected fields, the working view when fields is omitted."),
	}
}

func linkCmd() Command {
	input := reflectInput(
		"https://things.dev/schema/link/input.json",
		"Input for `link`. Self-edges (source == target) are rejected.",
		opline.LinkLine{},
	)
	return Command{
		Name:        "link",
		Description: "Create a typed edge between two things.",
		Input:       input,
		Output:      edgeOutput("https://things.dev/schema/edge.json", "The created edge — projected to the selected fields, a trimmed default when fields is omitted."),
	}
}

func unlinkCmd() Command {
	input := reflectInput(
		"https://things.dev/schema/unlink/input.json",
		"Input for `unlink`.",
		opline.LinkLine{},
	)
	return Command{
		Name:        "unlink",
		Description: "Remove a typed edge between two things.",
		Input:       input,
		Output:      edgeOutput("https://things.dev/schema/edge.json", "The removed edge — projected to the selected fields, a trimmed default when fields is omitted."),
	}
}

// applyCmd schema describes one op in the JSON Lines stream: a discriminated union
// over op, reflected from the internal/opline op structs the same dispatch in
// cmd/things/apply.go decodes into. $ref handles ($name) appear as ordinary
// strings in id/source/target positions; their forward-only resolution is a
// runtime rule the CLI enforces. Every branch is reflected from the same
// EdgeOp type for link and unlink (they share one Go type in the real
// dispatch too), distinguished only by the op const withOpConst pins in.
func applyCmd() Command {
	input := map[string]any{
		"$schema":     Dialect,
		"$id":         "https://things.dev/schema/apply/input.json",
		"description": "One op in an `apply` batch; the batch runs in order, in one transaction. $ref handles resolve forward-only at runtime.",
		"oneOf": []any{
			withOpConst(reflectOp(opline.NewOp{}), "new"),
			withOpConst(reflectOp(opline.UpdateOp{}), "update"),
			withOpConst(reflectOp(opline.EdgeOp{}), "link"),
			withOpConst(reflectOp(opline.EdgeOp{}), "unlink"),
			withOpConst(reflectOp(opline.DeleteOp{}), "delete"),
		},
	}
	output := map[string]any{
		"$schema":     Dialect,
		"$id":         "https://things.dev/schema/apply/output.json",
		"description": "Per-op result, aligned 1:1 with input: a thing (new/update/delete) or an edge (link/unlink). `fields` projects each op by its own result type; omitted, each op defaults to its result type's working view (the thing working view for new/update/delete, the trimmed edge default for link/unlink), matching the singular mutations. fields `all` restores the full row.",
		"oneOf": []any{
			thingResultOutput("https://things.dev/schema/thing.json", "A thing, projected to the selected fields."),
			edgeOutput("https://things.dev/schema/edge.json", "An edge, projected to the selected fields."),
		},
	}
	return Command{
		Name:        "apply",
		Description: "Run a batch of op-tagged operations in one transaction, with $ref handles.",
		Input:       input,
		Output:      output,
	}
}

// --- query commands (no input payload) ------------------------------------

func showCmd() Command {
	out := thingOutput(
		"https://things.dev/schema/show/output.json",
		"A thing with its full edge hydration, own comments, inherited context, and siblings.",
		map[string]any{
			"comments":          map[string]any{"type": "array", "items": commentEntrySchema()},
			"inherited_context": map[string]any{"type": "array", "items": inheritedEntrySchema()},
			"siblings":          map[string]any{"type": "array", "items": edgeRefSchema()},
		},
	)
	return Command{Name: "show", Description: "Show a thing by ID or prefix.", Output: out}
}

// commentEntrySchema describes one of a thing's own comments as view.Compose
// surfaces it (view.CommentEntry): the comment body with inline provenance.
func commentEntrySchema() map[string]any {
	return map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"id":          strSchema(),
			"body":        strSchema(),
			"created_at":  strSchema(),
			"created_by":  strSchema(),
			"session":     strSchema(),
			"from_status": strSchema(),
			"to_status":   strSchema(),
		},
	}
}

// inheritedEntrySchema describes one piece of context inherited down the
// child_of chain (view.InheritedEntry): an ancestor's body, or a comment pinned
// to an ancestor. kind is "comment" for the latter; the provenance fields are
// populated only for comment entries.
func inheritedEntrySchema() map[string]any {
	return map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"id":         strSchema(),
			"title":      strSchema(),
			"body":       strSchema(),
			"kind":       strSchema(),
			"created_at": strSchema(),
			"created_by": strSchema(),
			"session":    strSchema(),
		},
	}
}

func listCmd() Command {
	filter := map[string]any{
		"$schema":              Dialect,
		"$id":                  "https://things.dev/schema/list/filter.json",
		"description":          "The `list` filter. status/type/subtype accept a string or array of strings (any-of). unparented keeps only things with no live child_of parent; combined with type it is the inbox query, {\"type\":\"note\",\"unparented\":true}. stale:true keeps only live things untouched for more than 14 days. search is a case-insensitive substring query (OR across whitespace-separated terms) over a thing's title/body, its goals' outcome/verification, and its comments. properties maps each key to a value or array of values (any-of). frontier (a string or array) selects on the derived frontier within whatever status matched. tags keeps things carrying all of the listed tags.",
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"status":     stringOrArray(),
			"type":       stringOrArray(),
			"unparented": boolSchema(),
			"stale":      boolSchema(),
			"subtype":    stringOrArray(),
			"search":     strSchema(),
			"frontier":   stringOrArray(),
			"tags": map[string]any{
				"type":     "array",
				"minItems": 1,
				"items":    strSchema(),
			},
			"properties": map[string]any{
				"type":                 "object",
				"additionalProperties": true,
			},
		},
	}
	return Command{
		Name:        "list",
		Description: "List things.",
		Input:       filter,
		Output:      thingOutput("https://things.dev/schema/thing.json", "A thing — projected to the selected fields, the working view when fields is omitted.", nil),
	}
}

func stringOrArray() map[string]any {
	return map[string]any{
		"oneOf": []any{
			map[string]any{"type": "string"},
			map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
		},
	}
}

func treeCmd() Command {
	out := map[string]any{
		"$schema":              Dialect,
		"$id":                  "https://things.dev/schema/tree/output.json",
		"description":          "A thing with its child_of subtree under `children` (recursive) — projected to the selected fields, the working view (carried on every node including descendants) when fields is omitted.",
		"type":                 "object",
		"additionalProperties": false,
		"properties": withExtra(thingProperties(), map[string]any{
			"children": map[string]any{
				"type":  "array",
				"items": map[string]any{"$ref": "#"},
			},
		}),
	}
	return Command{Name: "tree", Description: "Show the child_of hierarchy rooted at a thing.", Output: out}
}

func readyCmd() Command {
	out := thingOutput(
		"https://things.dev/schema/ready/output.json",
		"A thing on the actionable frontier plus an unblocks count. With include_claimed, claimed rows also carry their session and claimed_at. Projected to the selected fields, the working view when fields is omitted.",
		map[string]any{
			"unblocks":   map[string]any{"type": "integer"},
			"session":    strSchema(),
			"claimed_at": strSchema(),
		},
	)
	return Command{Name: "ready", Description: "List actionable work, optionally including claimed rows.", Output: out}
}

// claimCmd, releaseCmd and schemaCmd take only arguments, no JSON payload.
// They're listed so every agent-facing command has one description, which the
// MCP tools reuse. schema has no MCP tool: each tool advertises its own input
// and output schemas.

func claimCmd() Command {
	out := reflectOp(db.Claim{})
	out["$schema"] = Dialect
	out["$id"] = "https://things.dev/schema/claim/output.json"
	out["description"] = "The claim now held on the thing. token is present only on a claim held by token (MCP), where it is the value to pass back to re-claim or release."
	return Command{
		Name:        "claim",
		Description: "Claim a thing as being worked right now (sets the claimed signal, out of ready).",
		Output:      out,
	}
}

func releaseCmd() Command {
	out := map[string]any{
		"$schema":              Dialect,
		"$id":                  "https://things.dev/schema/release/output.json",
		"description":          "The released thing's id. Releasing an unclaimed thing is not an error.",
		"type":                 "object",
		"additionalProperties": false,
		"properties":           map[string]any{"thing_id": strSchema()},
	}
	return Command{
		Name:        "release",
		Description: "Release a claimed thing (clears the claimed signal).",
		Output:      out,
	}
}

func schemaCmd() Command {
	return Command{
		Name:        "schema",
		Description: "Print JSON Schema for command inputs and outputs.",
	}
}

func withExtra(base, extra map[string]any) map[string]any {
	maps.Copy(base, extra)
	return base
}
