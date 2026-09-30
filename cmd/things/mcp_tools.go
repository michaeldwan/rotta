package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"reflect"
	"slices"
	"strings"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/michaeldwan/things/internal/web"
)

// mcpTool is one agent-facing command served as an MCP tool. Its input is a
// JSON object holding what the CLI takes as positional arguments, flags and
// --body payload; run moves each into the command's own struct and runs the
// command's exec, so the tool and the CLI share one implementation.
//
// Nothing a tool takes names a project: the connection's project is the
// command's project (see mcpCaller), and new and apply don't take scopes
// (refuseScopes). Prose fields take text only, never an
// {"@file": path} ref, which would read the server's disk.
//
// A tool's result is one JSON object, described by its output schema and
// returned both as structuredContent and as the same JSON in a text block. A
// command that prints one JSON line returns that line. A command that can
// print several returns them as {"items":[...]} whatever the count, so the
// shape doesn't depend on how many results there are.
type mcpTool struct {
	name        string
	title       string
	description string
	input       map[string]any
	// items describes the result list of a tool whose command can print
	// several lines, which it returns as {"items":[...]}. Empty for a tool
	// whose command prints exactly one line.
	items string
	// typed names the fields of one result its output schema types: the
	// fields a call returns when it omits fields (for apply, whose results
	// are things or edges, those of both). The schema admits every other field
	// without describing it (typedOutput). Empty types them all.
	typed       []string
	output      map[string]any
	annotations *mcp.ToolAnnotations
	run         func(cl *caller, args json.RawMessage) error
}

// tool is t as go-sdk serves it in tools/list.
func (t mcpTool) tool() *mcp.Tool {
	return &mcp.Tool{
		Name:         t.name,
		Title:        t.title,
		Description:  t.description,
		InputSchema:  t.input,
		OutputSchema: t.output,
		Annotations:  t.annotations,
	}
}

// result is a successful call's result from the JSON Lines its command
// printed: the one line, or every line under items.
func (t mcpTool) result(out []byte) (*mcp.CallToolResult, error) {
	lines, err := splitJSONLines(out)
	if err != nil {
		return nil, err
	}
	var structured json.RawMessage
	if t.items == "" {
		if len(lines) != 1 {
			return nil, fmt.Errorf("%s printed %d results, expected 1", t.name, len(lines))
		}
		structured = lines[0]
	} else if structured, err = jsonutil.Marshal(map[string][]json.RawMessage{"items": lines}); err != nil {
		return nil, err
	}
	return &mcp.CallToolResult{
		Content:           []mcp.Content{&mcp.TextContent{Text: string(structured)}},
		StructuredContent: structured,
	}, nil
}

// splitJSONLines returns each JSON value in out, never nil, so an empty
// result is an empty list.
func splitJSONLines(out []byte) ([]json.RawMessage, error) {
	lines := []json.RawMessage{}
	dec := json.NewDecoder(bytes.NewReader(out))
	for {
		var line json.RawMessage
		if err := dec.Decode(&line); err == io.EOF {
			return lines, nil
		} else if err != nil {
			return nil, err
		}
		lines = append(lines, line)
	}
}

// readOnly annotates a tool that changes nothing.
func readOnly() *mcp.ToolAnnotations {
	return &mcp.ToolAnnotations{ReadOnlyHint: true}
}

// writes annotates a tool that writes, destructive when it can delete or
// overwrite what's there rather than only add to it.
func writes(destructive bool) *mcp.ToolAnnotations {
	return &mcp.ToolAnnotations{DestructiveHint: &destructive}
}

// validate checks a call's arguments against the tool's published input
// schema, reporting a failure as the CLI reports a payload that fails its
// command schema.
func (t mcpTool) validate(args json.RawMessage) error {
	return schema.ValidateAgainst("mcp:"+t.name, t.input, args)
}

// mcpTools is the tool set, built once: the schemas are static for the
// process.
var mcpTools = sync.OnceValue(func() []mcpTool {
	tools := []mcpTool{
		{
			name:        "new",
			title:       "Create a thing",
			annotations: writes(false),
			typed:       defaultFields(mutationSets),
			input: described(withoutMergeOnlyGoalFields(withoutScopes(payloadInput("new", map[string]any{"fields": fieldsArg()}))), map[string]string{
				"goals":      "A plan's goals, each an outcome and how to verify it. A plan without goals is blocked.",
				"message":    closingMessage,
				"properties": propertiesBag,
			}),
			run: func(cl *caller, raw json.RawMessage) error {
				var c NewCmd
				args, err := parseToolArgs(raw, argField{"fields", &c.Fields})
				if err != nil {
					return err
				}
				c.Reader = args.payload()
				return c.exec(cl)
			},
		},
		{
			name:        "comment",
			title:       "Comment on a thing",
			annotations: writes(false),
			typed:       defaultFields(commentSets),
			input: payloadInput("comment", map[string]any{
				"id":     stringArg("Thing ID or prefix to home the comment on (a comment has exactly one home)."),
				"fields": fieldsArg(),
			}, "id"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c CommentCmd
				var id string
				args, err := parseToolArgs(raw, argField{"id", &id}, argField{"fields", &c.Fields})
				if err != nil {
					return err
				}
				c.IDs = []string{id}
				c.Reader = args.payload()
				return c.exec(cl)
			},
		},
		{
			name:        "show",
			title:       "Show things",
			items:       "One thing per id, in the order given.",
			annotations: readOnly(),
			typed:       baseDefaults,
			input: argsInput("show", map[string]any{
				"ids":    idsArg("Thing IDs or prefixes."),
				"fields": fieldsArg(),
			}, "ids"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c ShowCmd
				if _, err := parseToolArgs(raw, argField{"ids", &c.IDs}, argField{"fields", &c.Fields}); err != nil {
					return err
				}
				return c.exec(cl)
			},
		},
		{
			name:        "list",
			title:       "List things",
			items:       "The matching things.",
			annotations: readOnly(),
			typed:       defaultFields(listSets),
			input: argsInput("list", map[string]any{
				"filter": listFilterArg(),
				"fields": fieldsArg(),
			}),
			run: func(cl *caller, raw json.RawMessage) error {
				var c ListCmd
				var filter json.RawMessage
				if _, err := parseToolArgs(raw, argField{"filter", &filter}, argField{"fields", &c.Fields}); err != nil {
					return err
				}
				if len(filter) > 0 {
					c.Filter = string(filter)
				}
				return c.exec(cl)
			},
		},
		{
			name:        "update",
			title:       "Update a thing",
			annotations: writes(false),
			typed:       defaultFields(mutationSets),
			input: described(payloadInput("update", map[string]any{"fields": fieldsArg()}, "id"), map[string]string{
				"goals": "Goal changes, each merged into the thing's goals: {id, outcome?, verification?, position?} edits one " +
					"(a prose edit returns it to declared), no id adds one, {id, remove:true} removes one, and " +
					"{id, stamp:{verdict, description?}} records a verdict. Goals not named are left as they are.",
				"comments":          "Comments to remove, each {id, remove:true}. Add comments with comment.",
				"message":           closingMessage,
				"properties":        propertiesBag + " null deletes a key.",
				"reparent_to":       "The thing's only child_of parent from now on; null removes every parent.",
				"reparent_notes_to": "A plan above this thing to move its open note descendants under, in this update, so it can close.",
			}),
			run: func(cl *caller, raw json.RawMessage) error {
				var c UpdateCmd
				args, err := parseToolArgs(raw, argField{"fields", &c.Fields})
				if err != nil {
					return err
				}
				c.Reader = args.payload()
				return c.exec(cl)
			},
		},
		{
			name:        "delete",
			title:       "Delete a thing",
			annotations: writes(true),
			typed:       defaultFields(mutationSets),
			input:       payloadInput("delete", map[string]any{"fields": fieldsArg()}, "id"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c DeleteCmd
				args, err := parseToolArgs(raw, argField{"fields", &c.Fields})
				if err != nil {
					return err
				}
				c.Reader = args.payload()
				return c.exec(cl)
			},
		},
		{
			name:        "link",
			title:       "Link two things",
			annotations: writes(false),
			typed:       defaultFields(edgeSets),
			input:       payloadInput("link", map[string]any{"fields": fieldsArg()}, "source", "target"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c LinkCmd
				args, err := parseToolArgs(raw, argField{"fields", &c.Fields})
				if err != nil {
					return err
				}
				c.Reader = args.payload()
				return c.exec(cl)
			},
		},
		{
			name:        "unlink",
			title:       "Unlink two things",
			annotations: writes(false),
			typed:       defaultFields(edgeSets),
			input:       payloadInput("unlink", map[string]any{"fields": fieldsArg()}, "source", "target"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c UnlinkCmd
				args, err := parseToolArgs(raw, argField{"fields", &c.Fields})
				if err != nil {
					return err
				}
				c.Reader = args.payload()
				return c.exec(cl)
			},
		},
		{
			name:        "apply",
			title:       "Apply a batch of ops",
			items:       "One result per op, in the order given: a thing for new, update and delete, an edge for link and unlink.",
			annotations: writes(true),
			typed:       slices.Concat(defaultFields(mutationSets), defaultFields(edgeSets)),
			input: argsInput("apply", map[string]any{
				"ops":    applyOpsArg(),
				"fields": fieldsArg(),
			}, "ops"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c ApplyCmd
				var ops []json.RawMessage
				if _, err := parseToolArgs(raw, argField{"ops", &ops}, argField{"fields", &c.Fields}); err != nil {
					return err
				}
				c.Reader = io.NopCloser(bytes.NewReader(bytes.Join(opsLines(ops), []byte("\n"))))
				return c.exec(cl)
			},
		},
		{
			name:        "tree",
			title:       "Show a subtree",
			items:       "One tree per id, in the order given.",
			annotations: readOnly(),
			typed:       append(defaultFields(treeSets), "children"),
			input: argsInput("tree", map[string]any{
				"ids":    idsArg("Root thing IDs or prefixes."),
				"depth":  map[string]any{"type": "integer", "minimum": 0, "description": helpOf(TreeCmd{}, "Depth")},
				"fields": fieldsArg(),
			}, "ids"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c TreeCmd
				if _, err := parseToolArgs(raw, argField{"ids", &c.IDs}, argField{"depth", &c.Depth}, argField{"fields", &c.Fields}); err != nil {
					return err
				}
				return c.exec(cl)
			},
		},
		{
			name:        "ready",
			title:       "List ready work",
			items:       "The things ready to pick up.",
			annotations: readOnly(),
			typed:       defaultFields(readySets),
			input: argsInput("ready", map[string]any{
				"targets":         idsArg("Thing IDs or prefixes: the ready work under them and their unfinished blockers. Omit for the whole project."),
				"include_claimed": map[string]any{"type": "boolean", "description": "Also return claimed work that is otherwise ready, with claimed_at."},
				"fields":          fieldsArg(),
			}),
			run: func(cl *caller, raw json.RawMessage) error {
				var c ReadyCmd
				if _, err := parseToolArgs(raw, argField{"targets", &c.Targets}, argField{"include_claimed", &c.IncludeClaimed}, argField{"fields", &c.Fields}); err != nil {
					return err
				}
				return c.exec(cl)
			},
		},
		{
			name:        "claim",
			title:       "Claim things",
			items:       "One claim per id, in the order given.",
			annotations: writes(false),
			input: argsInput("claim", map[string]any{
				"ids":   idsArg("Thing IDs or prefixes to claim."),
				"token": stringArg("A token an earlier claim returned, to re-claim what it holds. Omit it to get a new one."),
			}, "ids"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c ClaimCmd
				if _, err := parseToolArgs(raw, argField{"ids", &c.IDs}, argField{"token", &c.Token}); err != nil {
					return err
				}
				return c.exec(cl)
			},
		},
		{
			name:        "release",
			title:       "Release claims",
			items:       "One result per id, in the order given.",
			annotations: writes(false),
			input: argsInput("release", map[string]any{
				"ids":   idsArg("Thing IDs or prefixes to release."),
				"token": stringArg("The token the claim returned: releases only what it holds. Omit it to release whoever holds it."),
			}, "ids"),
			run: func(cl *caller, raw json.RawMessage) error {
				var c ReleaseCmd
				if _, err := parseToolArgs(raw, argField{"ids", &c.IDs}, argField{"token", &c.Token}); err != nil {
					return err
				}
				return c.exec(cl)
			},
		},
	}
	// Each tool is described by its command's published schema, the text
	// `things schema` prints, so the two can't drift.
	for i := range tools {
		c, ok := schema.For(tools[i].name)
		if !ok || c.Output == nil {
			panic("mcp: no published output schema for " + tools[i].name)
		}
		tools[i].description = c.Description
		tools[i].output = toolOutput(tools[i].name, typedOutput(c.Output, tools[i].typed), tools[i].items)
	}
	return tools
})

// argField names one tool argument taken out of a call's arguments into dst,
// the command struct field it stands for.
type argField struct {
	key string
	dst any
}

// toolArgs is what remains of a call's arguments once the ones standing for
// positional arguments and flags are taken: the command's JSON payload.
type toolArgs map[string]json.RawMessage

// parseToolArgs decodes a call's arguments, moving each named field into its
// destination. The arguments were already validated against the tool's input
// schema, so a decode failure here is a mismatch between schema and struct.
func parseToolArgs(raw json.RawMessage, fields ...argField) (toolArgs, error) {
	var args toolArgs
	if err := json.Unmarshal(raw, &args); err != nil {
		return nil, &thingserr.InvalidJSONError{Detail: err.Error()}
	}
	for _, f := range fields {
		v, ok := args[f.key]
		if !ok {
			continue
		}
		delete(args, f.key)
		if err := json.Unmarshal(v, f.dst); err != nil {
			return nil, &thingserr.InvalidJSONError{Detail: fmt.Sprintf("%s: %s", f.key, err)}
		}
	}
	return args, nil
}

// payload is the remaining arguments as the one-object stream a command reads
// from --body.
func (a toolArgs) payload() io.ReadCloser {
	b, err := json.Marshal(map[string]json.RawMessage(a))
	if err != nil {
		b = []byte(`{}`) // unreachable: every value came from valid JSON
	}
	return io.NopCloser(bytes.NewReader(b))
}

func opsLines(ops []json.RawMessage) [][]byte {
	lines := make([][]byte, len(ops))
	for i, op := range ops {
		lines[i] = op
	}
	return lines
}

// --- output schemas --------------------------------------------------------

// toolOutput is a tool's output schema, built on its command's published
// schema for one output line: that schema itself for a tool returning one
// line, or an object whose items list holds any number of them.
func toolOutput(cmd string, line map[string]any, items string) map[string]any {
	id := "https://things.dev/schema/mcp/" + cmd + "/output.json"
	if items == "" {
		out := nested(line, "#")
		out["$schema"] = schema.Dialect
		out["$id"] = id
		return out
	}
	return map[string]any{
		"$schema":              schema.Dialect,
		"$id":                  id,
		"type":                 "object",
		"additionalProperties": false,
		"required":             []any{"items"},
		"properties": map[string]any{
			"items": map[string]any{
				"type":        "array",
				"description": items,
				"items":       nested(line, "#/properties/items/items"),
			},
		},
	}
}

// typedOutput is a command's published schema for one output line, cut down
// for a tool's output schema, as a copy:
//
//   - it types only the named fields, the ones a call returns when it omits
//     fields, and admits the rest untyped: a call that asks for them gets
//     them. A schema offering several result shapes (apply's thing or edge)
//     cuts each one down; they become anyOf, since objects that admit any
//     field no longer exclude each other.
//   - an enum is typed by its JSON type alone. The values are listed where a
//     model needs them: in the input schemas that take them, and for status,
//     type and frontier in the server's instructions.
//
// No names leaves s as published. The full shape of every field is in the
// published schema. A tool's output schema is kept small because a client
// may show it to the model on every turn, in a space all the tools share: pi's
// codemode lists tools only until its token budget runs out, and the model
// has to go and find the rest.
func typedOutput(s map[string]any, names []string) map[string]any {
	if len(names) == 0 {
		return s
	}
	out := nested(s, "#") // a copy: the published schema is shared
	if variants, ok := out["oneOf"].([]any); ok {
		delete(out, "oneOf")
		anyOf := make([]any, len(variants))
		for i, v := range variants {
			anyOf[i] = typedOutput(v.(map[string]any), names)
		}
		out["anyOf"] = anyOf
		return out
	}
	props, _ := out["properties"].(map[string]any)
	typed := map[string]any{}
	for _, name := range names {
		if p, ok := props[name]; ok {
			typed[name] = p
		}
	}
	out["properties"] = typed
	// Absent, additionalProperties admits any other field, as true would, and
	// a client rendering the schema as a type adds nothing for it.
	delete(out, "additionalProperties")
	eachSchema(out, func(sub map[string]any) { delete(sub, "enum") })
	return out
}

// defaultFields names the top-level fields a command returns when a call
// omits fields.
func defaultFields(sets projectionSets) []string {
	var names []string
	for _, path := range sets.def.Paths {
		if !slices.Contains(names, path[0]) {
			names = append(names, path[0])
		}
	}
	return names
}

// nested returns a copy of s to place at the JSON pointer at within one
// schema document: every $schema and $id is dropped, so nothing inside starts
// a schema resource of its own, and every local $ref ("#", "#/...") is
// rebased onto at, so it names the same subschema from its new place. Tree's
// children refer to the tree node as "#".
func nested(s map[string]any, at string) map[string]any {
	out, _ := rebase(s, at).(map[string]any)
	return out
}

func rebase(v any, at string) any {
	switch v := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for k, child := range v {
			switch k {
			case "$schema", "$id":
				continue
			case "$ref":
				if ref, ok := child.(string); ok && strings.HasPrefix(ref, "#") {
					child = at + strings.TrimPrefix(ref, "#")
				}
			default:
				child = rebase(child, at)
			}
			out[k] = child
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, child := range v {
			out[i] = rebase(child, at)
		}
		return out
	default:
		return v
	}
}

// --- input schemas ---------------------------------------------------------

// payloadInput is a tool input built on cmd's published payload schema, less
// its file refs, plus extra properties for the command's positional arguments
// and flags. required adds to the payload's own required fields: an id the
// CLI may take positionally is required in the payload here.
func payloadInput(cmd string, extra map[string]any, required ...string) map[string]any {
	c, ok := schema.For(cmd)
	if !ok || c.Input == nil {
		panic("mcp: no payload schema for " + cmd)
	}
	in := typesOnly(schema.WithoutFileRefs(c.Input))
	in["$id"] = toolInputID(cmd)
	props := in["properties"].(map[string]any)
	maps.Copy(props, extra)
	if len(required) > 0 {
		have, _ := in["required"].([]any)
		for _, r := range required {
			have = append(have, r)
		}
		in["required"] = have
	}
	return in
}

// argsInput is a tool input for a command that takes no payload: an object of
// its arguments.
func argsInput(cmd string, props map[string]any, required ...string) map[string]any {
	in := map[string]any{
		"$schema":              schema.Dialect,
		"$id":                  toolInputID(cmd),
		"type":                 "object",
		"additionalProperties": false,
		"properties":           props,
	}
	if len(required) > 0 {
		req := make([]any, len(required))
		for i, r := range required {
			req[i] = r
		}
		in["required"] = req
	}
	return in
}

func toolInputID(cmd string) string {
	return "https://things.dev/schema/mcp/" + cmd + "/input.json"
}

// embedded returns a published schema for nesting inside a tool input: a copy
// without file refs, $schema or $id.
func embedded(s map[string]any) map[string]any {
	out := schema.WithoutFileRefs(s)
	delete(out, "$schema")
	delete(out, "$id")
	return out
}

// typesOnly strips from an input schema, in place, the rules a client can't
// turn into a type, and returns it. A client that renders a tool's input as a
// TypeScript type (pi's codemode) renders a schema with allOf as the
// intersection of its parts, and a part that is only an if/then rule as
// unknown: new's input, whose root carries the terminal-message rule in
// allOf, renders as `args: unknown`. What it strips:
//
//   - allOf, if, then and else, the conditional and combined rules;
//   - the properties declared on an open map (additionalProperties true),
//     which only refuse the reserved keys of a thing's properties bag.
//
// The server still enforces all of them: each command validates what it's
// given against its published schema, which keeps them.
func typesOnly(s map[string]any) map[string]any {
	eachSchema(s, func(sub map[string]any) {
		for _, k := range []string{"allOf", "if", "then", "else"} {
			delete(sub, k)
		}
		if sub["additionalProperties"] == true {
			delete(sub, "properties")
		}
	})
	return s
}

// withoutDescriptions strips every description from s, in place, and returns
// it.
func withoutDescriptions(s map[string]any) map[string]any {
	eachSchema(s, func(sub map[string]any) { delete(sub, "description") })
	return s
}

// eachSchema calls fn on s and then on each schema nested in it, as a
// property, an item, a map value or a branch. fn may delete keywords from the
// schema it's given; what it leaves is walked next.
func eachSchema(s map[string]any, fn func(map[string]any)) {
	fn(s)
	walk := func(v any) {
		if sub, ok := v.(map[string]any); ok {
			eachSchema(sub, fn)
		}
	}
	for k, child := range s {
		switch k {
		case "properties":
			// Property name to schema: the names are data, not keywords.
			for _, p := range child.(map[string]any) {
				walk(p)
			}
		case "items", "additionalProperties", "if", "then", "else":
			walk(child)
		case "oneOf", "anyOf", "allOf":
			for _, b := range child.([]any) {
				walk(b)
			}
		}
	}
}

// withoutMergeOnlyGoalFields drops id, remove and stamp from the goal entries
// a create input takes, and returns in. They name an existing goal, so the
// published schema documents them as rejected on create; a tool input leaves
// them out rather than advertise them.
func withoutMergeOnlyGoalFields(in map[string]any) map[string]any {
	goals, _ := in["properties"].(map[string]any)["goals"].(map[string]any)
	item, _ := goals["items"].(map[string]any)
	if props, ok := item["properties"].(map[string]any); ok {
		for _, k := range []string{"id", "remove", "stamp"} {
			delete(props, k)
		}
		item["required"] = []any{"outcome", "verification"}
	}
	return in
}

func listFilterArg() map[string]any {
	c, _ := schema.For("list")
	filter := typesOnly(embedded(c.Input))
	filter["description"] = "status, type, subtype and frontier each take a value or a list (any of). " +
		"unparented:true keeps things with no child_of parent ({\"type\":\"note\",\"unparented\":true} is the inbox); " +
		"stale:true, things untouched for 14 days; search, any of its words in a title, body, goal or comment; " +
		"tags, things with all of them; properties, a key to a value or a list of values."
	return filter
}

// described sets the descriptions of in's top-level fields, in place, and
// returns in: each named field gets the description given, and any
// description nested in it is dropped, so the one given says all of it. It
// panics on a field in doesn't have, at startup.
//
// A tool input takes these in place of the published ones, which are written
// for `things schema` and can run to a paragraph. A client may list every
// tool's input on every turn, in a space all its tools share: pi's codemode
// lists tools only until its token budget runs out, and the rest the model
// has to go and find.
func described(in map[string]any, descs map[string]string) map[string]any {
	props := in["properties"].(map[string]any)
	for field, desc := range descs {
		p, ok := props[field].(map[string]any)
		if !ok {
			panic("mcp: no input field " + field)
		}
		withoutDescriptions(p)["description"] = desc
	}
	return in
}

// closingMessage describes the message a write takes: the rule the published
// schema states with if/then, which a tool input doesn't carry (typesOnly).
const closingMessage = "Why the thing closed: required when status is done or canceled."

const propertiesBag = "Free-form properties. A key naming a column (title, status, …) is refused."

func applyOpsArg() map[string]any {
	c, _ := schema.For("apply")
	ops := withoutDescriptions(typesOnly(embedded(c.Input)))
	if branches, ok := ops["oneOf"].([]any); ok {
		for _, b := range branches {
			if branch, ok := b.(map[string]any); ok {
				withoutScopes(branch)
				if op, _ := branch["properties"].(map[string]any)["op"].(map[string]any); op["const"] == "new" {
					withoutMergeOnlyGoalFields(branch)
				}
			}
		}
	}
	return map[string]any{
		"type":     "array",
		"minItems": 1,
		"description": "The ops to run, in order, all in one transaction. Each op is the input of the tool it names, " +
			"described there, less fields; a new op may set ref, a $name a later op uses in place of its id.",
		"items": ops,
	}
}

// withoutScopes drops scopes from an input schema's top-level properties and
// returns it. A connection's project is its whole scope: a thing made over MCP
// is stamped with that project (mcpCaller), never with scopes the call names.
func withoutScopes(in map[string]any) map[string]any {
	if props, ok := in["properties"].(map[string]any); ok {
		delete(props, "scopes")
	}
	return in
}

// refuseScopes refuses a call that sets scopes: new's own scopes, or an apply
// op's. The input schema has no scopes property, so the schema would refuse
// it too, but under apply's oneOf that reads as a failure to match any op;
// this names the field and why it isn't taken.
func refuseScopes(tool string, raw json.RawMessage, p web.Project) error {
	var field string
	switch tool {
	case "new":
		var args map[string]json.RawMessage
		if json.Unmarshal(raw, &args) == nil {
			if _, ok := args["scopes"]; ok {
				field = "scopes"
			}
		}
	case "apply":
		var args struct {
			Ops []map[string]json.RawMessage `json:"ops"`
		}
		if json.Unmarshal(raw, &args) == nil {
			for i, op := range args.Ops {
				if _, ok := op["scopes"]; ok {
					field = fmt.Sprintf("ops[%d].scopes", i)
					break
				}
			}
		}
	}
	if field == "" {
		return nil
	}
	return &thingserr.ValidationError{
		Field: field,
		Message: fmt.Sprintf("scopes is not taken over MCP: a thing made through this connection is stamped with its project, %s/%s (%s)",
			p.Owner, p.Name, strings.Join(p.Scopes, ", ")),
	}
}

func stringArg(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}

// idsArg is a list of thing ids. Its description is written here rather than
// taken from the CLI help, which describes the JSON Lines the CLI prints per
// id; a tool returns them under items.
func idsArg(desc string) map[string]any {
	return map[string]any{
		"type":        "array",
		"minItems":    1,
		"items":       map[string]any{"type": "string"},
		"description": desc,
	}
}

// fieldsArg is the fields argument every tool returning things, edges or
// comments takes. Its description is written here rather than taken from the
// CLI help, which also explains each command's default; the output schema
// types the fields a call returns by default (typedOutput).
func fieldsArg() map[string]any {
	return stringArg("Comma-separated dotted paths to return, or all or slim.")
}

// helpOf returns the CLI help text on cmd's field, so a tool argument is
// described in the same words as the flag or argument it stands for.
func helpOf(cmd any, field string) string {
	f, ok := reflect.TypeOf(cmd).FieldByName(field)
	if !ok {
		panic(fmt.Sprintf("mcp: %T has no field %s", cmd, field))
	}
	return f.Tag.Get("help")
}
