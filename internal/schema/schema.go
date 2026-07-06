// Package schema emits JSON Schema (draft 2020-12) for every things command's
// input payload and output line shape. The schemas are the agent-facing
// self-documentation and validation surface, and the substrate any future
// surface (MCP, code-mode) compiles from.
//
// Enum value lists are sourced from the db package's exported accessors, so a
// new status or edge type flows into the schemas without a second edit. The
// structural and cross-field rules a static schema can express (required
// fields, enum membership, unknown-key rejection, the declaration gate, record
// field/status rules, the terminal-message rule on create) are encoded here and
// pinned to the real validators by the parity test in this package.
//
// Rules a static schema cannot express are documented inline and left to the
// CLI: title control-character scanning beyond the BMP, edge self-loop
// rejection (value equality across two fields), cycle detection, $ref
// resolution in apply (stateful/runtime), and every update-path cross-field
// gate (declaration/terminal-message depend on the merged row state, not the
// payload alone).
package schema

import (
	"maps"

	"github.com/michaeldwan/things/internal/db"
)

// Dialect is the JSON Schema dialect every emitted schema declares.
const Dialect = "https://json-schema.org/draft/2020-12/schema"

// Command is one command's published input/output schema pair.
type Command struct {
	Name        string `json:"command"`
	Description string `json:"description"`
	// Input is the JSON Schema for the command's payload, or nil for
	// query-only commands that take no JSON body.
	Input map[string]any `json:"input,omitempty"`
	// Output is the JSON Schema for one output line (NDJSON commands emit one
	// such value per line).
	Output map[string]any `json:"output,omitempty"`
}

// nonWhitespace matches any string containing at least one non-whitespace
// character — the schema analog of strings.TrimSpace(s) != "", used wherever a
// validator treats a whitespace-only string as empty.
const nonWhitespace = `\S`

// titlePattern forbids C0, DEL, and C1 control characters, mirroring
// validateTitle for the codepoints expressible in an ECMA-262 pattern.
const titlePattern = `^[^\x00-\x1f\x7f-\x9f]*$`

// Commands returns every command's schema, in a stable order.
func Commands() []Command {
	return []Command{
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
		facetsCmd(),
	}
}

// For returns the schema for a single command by name.
func For(name string) (Command, bool) {
	for _, c := range Commands() {
		if c.Name == name {
			return c, true
		}
	}
	return Command{}, false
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

func fileRefSchema() map[string]any {
	return map[string]any{
		"type":                 "object",
		"description":          "Read this field's raw contents from the named file, relative to the current working directory. Distinct from --body @file, which reads the whole payload.",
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

func nonEmptyProseFieldSchema() map[string]any {
	return map[string]any{
		"oneOf": []any{
			map[string]any{"type": "string", "pattern": nonWhitespace},
			fileRefSchema(),
		},
	}
}

// prioritySchema describes the priority column: an integer bounded to {-1, 0, 1}
// (1 = more important, 0 = normal, -1 = less). Mirrors db.validatePriority.
func prioritySchema() map[string]any {
	return map[string]any{"type": "integer", "enum": []any{-1, 0, 1}}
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

// propertiesField is the schema for a thing's free-form properties bag: an
// object that rejects the keys reclaimed as top-level columns (mirrors
// rejectColumnProperties) but accepts any other key.
func propertiesField() map[string]any {
	return map[string]any{
		"type":                 "object",
		"description":          "Free-form property bag. Keys that name a column (title, status, priority, …) plus the deprecated \"kind\" are reserved as top-level fields and rejected here.",
		"properties":           reservedPropertyKeys(),
		"additionalProperties": true,
	}
}

// reservedPropertyKeys marks the keys forbidden inside the properties bag as
// not-allowed, mirroring db.rejectColumnProperties. Sourced from
// db.ReservedPropertyKeys (columns + deprecated aliases) so it can't drift.
func reservedPropertyKeys() map[string]any {
	keys := map[string]any{}
	for _, k := range db.ReservedPropertyKeys() {
		keys[k] = false
	}
	return keys
}

// --- shared cross-field clauses (create path) -----------------------------

// declarationGateClause: a status in the post-observed set requires a non-empty
// outcome and conditions. Mirrors validateDeclarationGate.
func declarationGateClause() any {
	return map[string]any{
		"if": map[string]any{
			"properties": map[string]any{
				"status": map[string]any{"enum": toAny(db.StatusesRequiringDeclaration())},
			},
			"required": []any{"status"},
		},
		"then": map[string]any{
			"properties": map[string]any{
				"outcome":    nonEmptyProseFieldSchema(),
				"conditions": nonEmptyProseFieldSchema(),
			},
			"required": []any{"outcome", "conditions"},
		},
	}
}

// terminalMessageClause: landing a thing at a terminal status requires a
// non-empty message in the payload. Mirrors validateTerminalMessage. The create
// path produces work only (records are captured via `things comment`, not
// `new`), so the rule applies unconditionally here. Faithful only on the create
// path, where the message must accompany the payload; the CLI's --message flag
// merges into the same field before validation, so the db-layer rule the parity
// test exercises matches.
func terminalMessageClause() any {
	return map[string]any{
		"if": map[string]any{
			"properties": map[string]any{"status": enumSchema(db.TerminalStatuses())},
			"required":   []any{"status"},
		},
		"then": map[string]any{
			"properties": map[string]any{
				"message": map[string]any{"type": "string", "pattern": nonWhitespace},
			},
			"required": []any{"message"},
		},
	}
}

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

func edgesField() map[string]any {
	byType := map[string]any{
		"type":                 "object",
		"additionalProperties": map[string]any{"type": "array", "items": edgeRefSchema()},
	}
	return map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"outgoing": byType,
			"incoming": byType,
		},
	}
}

// thingProperties is the full property set of an output Thing. Query commands
// project a subset via --fields, so output schemas mark nothing required and
// reuse this set.
func thingProperties() map[string]any {
	return map[string]any{
		"id":               strSchema(),
		"title":            strSchema(),
		"body":             strSchema(),
		"status":           enumSchema(db.ValidStatuses()),
		"effective_status": enumSchema(db.EffectiveStatuses()),
		"type":             enumSchema(db.ValidThingTypes()),
		"subtype":          strSchema(),
		"outcome":          strSchema(),
		"conditions":       strSchema(),
		"priority":         prioritySchema(),
		"created_at":       strSchema(),
		"updated_at":       strSchema(),
		"created_by":       strSchema(),
		"updated_by":       strSchema(),
		"created_host":     strSchema(),
		"updated_host":     strSchema(),
		"created_session":  strSchema(),
		"updated_session":  strSchema(),
		// created_identity/updated_identity are the composite `actor@host · session`
		// glance render db.scanThing derives from the twins above (FormatIdentity).
		// Carried on every output Thing so the web forest can show who last touched
		// an active row.
		"created_identity": strSchema(),
		"updated_identity": strSchema(),
		"properties":       map[string]any{"type": "object"},
		"edges":            edgesField(),
	}
}

func thingOutput(id, desc string, extra map[string]any) map[string]any {
	props := thingProperties()
	maps.Copy(props, extra)
	return map[string]any{
		"$schema":              Dialect,
		"$id":                  id,
		"description":          desc,
		"type":                 "object",
		"additionalProperties": false,
		"properties":           props,
	}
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

func createInputProps() map[string]any {
	return map[string]any{
		"title":      map[string]any{"type": "string", "minLength": 1, "pattern": titlePattern},
		"body":       proseFieldSchema(),
		"status":     enumSchema(db.ValidStatuses()),
		"type":       map[string]any{"const": db.ThingTypeWork},
		"subtype":    strSchema(),
		"outcome":    proseFieldSchema(),
		"conditions": proseFieldSchema(),
		"priority":   prioritySchema(),
		"properties": propertiesField(),
		"scopes":     map[string]any{"type": "array", "items": strSchema()},
		"message":    strSchema(),
	}
}

func newCmd() Command {
	input := rootObject(
		"https://things.dev/schema/new/input.json",
		"Payload for `things new`. Creates work only; title is required, type optional and defaults to work. Comments are captured with `things comment`. status defaults to observed.",
		createInputProps(),
		[]string{"title"},
		[]any{declarationGateClause(), terminalMessageClause()},
	)
	return Command{
		Name:        "new",
		Description: "Create a new work thing.",
		Input:       input,
		Output:      thingOutput("https://things.dev/schema/thing.json", "The created thing — projected to the selected --fields, the working view when --fields is omitted.", nil),
	}
}

// commentCmd schema describes the `things comment` payload: a note whose body
// carries the content. status/outcome/subtype/message are absent by design — a
// comment is complete when written — and additionalProperties:false rejects
// them. A single positional id (argv, not payload) homes the comment on that
// thing; a comment must have a home.
func commentCmd() Command {
	input := rootObject(
		"https://things.dev/schema/comment/input.json",
		"Payload for `things comment`. The body is the note's content; an optional title labels it. A single positional id (argv) homes the comment on that thing — a comment must have a home. No status/outcome/subtype/message — a comment is complete when written.",
		map[string]any{
			"title": map[string]any{"type": "string", "pattern": titlePattern},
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
		"description":          "The created comment, a row in the standalone comments table — projected to the selected --fields, a trimmed default when --fields is omitted.",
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

// updateInputProps mirrors UpdateParams: every field optional, the row's
// existing state supplies anything the patch omits. Cross-field gates
// (outcome, terminal-message) depend on the merged row and are CLI-only here.
func updateInputProps() map[string]any {
	return map[string]any{
		"id":         strSchema(),
		"title":      map[string]any{"type": "string", "minLength": 1, "pattern": titlePattern},
		"body":       proseFieldSchema(),
		"status":     enumSchema(db.ValidStatuses()),
		"type":       enumSchema(db.ValidThingTypes()),
		"subtype":    strSchema(),
		"outcome":    proseFieldSchema(),
		"conditions": proseFieldSchema(),
		"priority":   prioritySchema(),
		"properties": map[string]any{
			"type":                 "object",
			"description":          "Merged into existing properties; a JSON null value deletes that key. Reserved column keys are rejected.",
			"properties":           reservedPropertyKeys(),
			"additionalProperties": true,
		},
		"message": strSchema(),
		// cascade is a transient operation option, not a stored field. It opts a
		// canceled transition into closing the target's eligible open child_of
		// descendants. Valid ONLY for a transition to canceled; rejected for done
		// and any non-terminal update. The transition-scoped limit depends on the
		// merged row state, so it's CLI-enforced, not encoded here.
		"cascade": map[string]any{
			"type":        "boolean",
			"description": "Transient (not stored): cancel the target's eligible open child_of descendants. Valid only for a transition to canceled; rejected for done and non-terminal updates.",
		},
	}
}

func updateCmd() Command {
	input := rootObject(
		"https://things.dev/schema/update/input.json",
		"Payload for `things update`. All fields optional (a patch). id may be positional instead. Cross-field gates (outcome required to advance, message required to land terminal) depend on the merged row state and are enforced by the CLI, not this schema.",
		updateInputProps(),
		nil,
		nil,
	)
	return Command{
		Name:        "update",
		Description: "Update a thing.",
		Input:       input,
		Output:      thingOutput("https://things.dev/schema/thing.json", "The updated thing — projected to the selected --fields, the working view when --fields is omitted.", nil),
	}
}

func deleteCmd() Command {
	input := rootObject(
		"https://things.dev/schema/delete/input.json",
		"Payload for `things delete`. id may be positional instead. No required fields — delete tombstones the thing and the rows it owns (properties, comments, incident edges). Fails when the target has open child_of descendants unless cascade opts into tombstoning them; distinct from status:canceled, which stays visible and queryable.",
		map[string]any{
			"id": strSchema(),
			// cascade is a transient operation option, not a stored field. Per-line
			// fallback for the --cascade flag: it tombstones the target's eligible open
			// child_of descendants. In bulk --cascade fills only lines that omit
			// cascade; a line that sets it under --cascade errors.
			"cascade": map[string]any{
				"type":        "boolean",
				"description": "Transient (not stored): tombstone the target's eligible open child_of descendants. Equivalent to the --cascade flag; supplying both for one line is an error.",
			},
		},
		nil,
		nil,
	)
	return Command{
		Name:        "delete",
		Description: "Delete a thing and the rows it owns (sync-safe tombstone).",
		Input:       input,
		Output:      thingOutput("https://things.dev/schema/thing.json", "The deleted thing, a pre-deletion snapshot — projected to the selected --fields, the working view when --fields is omitted.", nil),
	}
}

func linkInputProps() map[string]any {
	return map[string]any{
		"source": strSchema(),
		"target": strSchema(),
		"type":   enumSchema(db.ValidEdgeTypes()),
	}
}

func linkCmd() Command {
	input := rootObject(
		"https://things.dev/schema/link/input.json",
		"Payload for `things link`. source/target may be positional. Self-edges (source == target) are rejected by the CLI.",
		linkInputProps(),
		[]string{"type"},
		nil,
	)
	return Command{
		Name:        "link",
		Description: "Create a typed edge between two things.",
		Input:       input,
		Output:      edgeOutput("https://things.dev/schema/edge.json", "The created edge — projected to the selected --fields, a trimmed default when --fields is omitted."),
	}
}

func unlinkCmd() Command {
	input := rootObject(
		"https://things.dev/schema/unlink/input.json",
		"Payload for `things unlink`. source/target may be positional.",
		map[string]any{
			"source": strSchema(),
			"target": strSchema(),
			"type":   enumSchema(db.ValidEdgeTypes()),
		},
		[]string{"type"},
		nil,
	)
	return Command{
		Name:        "unlink",
		Description: "Remove a typed edge between two things.",
		Input:       input,
		Output:      edgeOutput("https://things.dev/schema/edge.json", "The removed edge — projected to the selected --fields, a trimmed default when --fields is omitted."),
	}
}

// applyCmd schema describes one op in the NDJSON stream: a discriminated union
// over op. $ref handles ($name) appear as ordinary strings in id/source/target
// positions; their forward-only resolution is a runtime rule the CLI enforces.
func applyCmd() Command {
	refField := map[string]any{
		"type":        "string",
		"pattern":     `^\$.+`,
		"description": "Optional handle, e.g. $plan, usable as an id in any later op.",
	}

	newOpProps := createInputProps()
	newOpProps["op"] = map[string]any{"const": "new"}
	newOpProps["ref"] = refField
	newOp := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties":           newOpProps,
		"required":             []any{"op", "title"},
		"allOf":                []any{declarationGateClause(), terminalMessageClause()},
	}

	updateOpProps := updateInputProps()
	updateOpProps["op"] = map[string]any{"const": "update"}
	updateOp := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties":           updateOpProps,
		"required":             []any{"op", "id"},
	}

	linkOpProps := linkInputProps()
	linkOpProps["op"] = map[string]any{"const": "link"}
	linkOp := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties":           linkOpProps,
		"required":             []any{"op", "source", "target", "type"},
	}

	unlinkOpProps := linkInputProps()
	unlinkOpProps["op"] = map[string]any{"const": "unlink"}
	unlinkOp := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties":           unlinkOpProps,
		"required":             []any{"op", "source", "target", "type"},
	}

	deleteOpProps := map[string]any{
		"id": strSchema(),
		// apply delete ops take a per-op cascade only — no invocation-level
		// --cascade fallback exists inside apply.
		"cascade": map[string]any{
			"type":        "boolean",
			"description": "Transient (not stored): tombstone the target's eligible open child_of descendants. Per-op only; apply has no invocation-level cascade fallback.",
		},
	}
	deleteOpProps["op"] = map[string]any{"const": "delete"}
	deleteOp := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties":           deleteOpProps,
		// apply has no positional-id fast path, so id must be in the payload —
		// same rule updateOp encodes. (Standalone deleteCmd takes id positionally,
		// so its schema leaves id optional; apply cannot.)
		"required": []any{"op", "id"},
	}

	input := map[string]any{
		"$schema":     Dialect,
		"$id":         "https://things.dev/schema/apply/input.json",
		"description": "One op in the `things apply` NDJSON stream (one JSON value per line, all in one transaction). $ref handles resolve forward-only at runtime.",
		"oneOf":       []any{newOp, updateOp, linkOp, unlinkOp, deleteOp},
	}
	output := map[string]any{
		"$schema":     Dialect,
		"$id":         "https://things.dev/schema/apply/output.json",
		"description": "Per-op result, aligned 1:1 with input: a thing (new/update/delete) or an edge (link/unlink). --fields projects each op by its own result type; omitted, each op defaults to its result type's working view (the thing working view for new/update/delete, the trimmed edge default for link/unlink), matching the singular mutations. --fields all restores the full row.",
		"oneOf": []any{
			thingOutput("https://things.dev/schema/thing.json", "A thing, projected to the selected --fields.", nil),
			edgeOutput("https://things.dev/schema/edge.json", "An edge, projected to the selected --fields."),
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
		"description":          "Value of --filter. status/type/subtype accept a string or array of strings (any-of). search is a case-insensitive substring query (OR across whitespace-separated terms) over a thing's title/body/outcome/conditions and its comments. properties maps each key to a value or array of values (any-of).",
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"status":  stringOrArray(),
			"type":    stringOrArray(),
			"subtype": stringOrArray(),
			"search":  strSchema(),
			"properties": map[string]any{
				"type":                 "object",
				"additionalProperties": true,
			},
		},
	}
	return Command{
		Name:        "list",
		Description: "List things. Input schema describes the --filter JSON, not a stdin payload.",
		Input:       filter,
		Output:      thingOutput("https://things.dev/schema/thing.json", "A thing — projected to the selected --fields, the working view when --fields is omitted.", nil),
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
		"description":          "A thing with its child_of subtree under `children` (recursive) — projected to the selected --fields, the working view (carried on every node including descendants) when --fields is omitted.",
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
		"A ready-to-pick-up thing plus an unblocks count — projected to the selected --fields, the working view when --fields is omitted.",
		map[string]any{"unblocks": map[string]any{"type": "integer"}},
	)
	return Command{Name: "ready", Description: "List things eligible to be picked up right now.", Output: out}
}

func facetsCmd() Command {
	listRow := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"key":            strSchema(),
			"multi_value":    map[string]any{"type": "boolean"},
			"declared_count": map[string]any{"type": "integer"},
		},
	}
	bucket := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"properties": map[string]any{
			"value": map[string]any{},
			"count": map[string]any{"type": "integer"},
		},
	}
	out := map[string]any{
		"$schema":     Dialect,
		"$id":         "https://things.dev/schema/facets/output.json",
		"description": "No-arg: one declared-facet row per line. With a key: one value-distribution bucket per line.",
		"oneOf":       []any{listRow, bucket},
	}
	return Command{Name: "facets", Description: "Show declared facets, or the value distribution for one.", Output: out}
}

func withExtra(base, extra map[string]any) map[string]any {
	maps.Copy(base, extra)
	return base
}
