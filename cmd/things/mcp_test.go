package main

import (
	"context"
	"encoding/json"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	jsonschemav6 "github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/web"
)

var (
	projectA   = web.Project{Owner: "md", Name: "alpha", Scopes: []string{"git:github.com/acme/alpha", "project:alpha"}}
	projectB   = web.Project{Owner: "md", Name: "beta", Scopes: []string{"git:github.com/acme/beta"}}
	claudeCode = &mcp.Implementation{Name: "claude-code", Version: "2.1.284"}
)

func mcpTestDB(t *testing.T) *db.DB {
	t.Helper()
	database, err := db.Open(filepath.Join(t.TempDir(), "things.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = database.Close() })
	return database
}

// mcpToolNamed is the tool called name.
func mcpToolNamed(t *testing.T, name string) mcpTool {
	t.Helper()
	i := slices.IndexFunc(mcpTools(), func(tool mcpTool) bool { return tool.name == name })
	require.GreaterOrEqual(t, i, 0, "no tool %q", name)
	return mcpTools()[i]
}

// callToolFor runs one tool call against project p as client, returning the
// result's text and whether it is an error.
func callToolFor(t *testing.T, database *db.DB, p web.Project, client *mcp.Implementation, name, args string) (string, bool) {
	t.Helper()
	res := callTool(context.Background(), database, p, client, mcpToolNamed(t, name), json.RawMessage(args))
	require.Len(t, res.Content, 1)
	text, ok := res.Content[0].(*mcp.TextContent)
	require.True(t, ok)
	return text.Text, res.IsError
}

// mustCall runs a tool call that must succeed. Its structuredContent must
// validate against the tool's output schema, and its text must be the same
// JSON. It returns the results: the items of a tool that returns items, or the
// one result of a tool that doesn't.
func mustCall(t *testing.T, database *db.DB, p web.Project, client *mcp.Implementation, name, args string) []map[string]any {
	t.Helper()
	tool := mcpToolNamed(t, name)
	res := callTool(context.Background(), database, p, client, tool, json.RawMessage(args))
	require.Len(t, res.Content, 1)
	text, ok := res.Content[0].(*mcp.TextContent)
	require.True(t, ok)
	require.False(t, res.IsError, "%s %s: %s", name, args, text.Text)

	structured, err := json.Marshal(res.StructuredContent)
	require.NoError(t, err)
	assert.JSONEq(t, string(structured), text.Text, "the text block is the structured result")
	var value map[string]any
	require.NoError(t, json.Unmarshal(structured, &value), "a result is one JSON object")
	validateToolOutput(t, tool, value)

	if tool.items == "" {
		return []map[string]any{value}
	}
	require.Contains(t, value, "items")
	items := []map[string]any{}
	for _, item := range value["items"].([]any) {
		items = append(items, item.(map[string]any))
	}
	return items
}

// validateToolOutput validates value against tool's advertised output schema.
func validateToolOutput(t *testing.T, tool mcpTool, value any) {
	t.Helper()
	require.NotNil(t, tool.output, "%s has no output schema", tool.name)
	b, err := json.Marshal(tool.output)
	require.NoError(t, err)
	var doc any
	require.NoError(t, json.Unmarshal(b, &doc))
	id := tool.output["$id"].(string)
	compiler := jsonschemav6.NewCompiler()
	require.NoError(t, compiler.AddResource(id, doc))
	sch, err := compiler.Compile(id)
	require.NoError(t, err)

	b, err = json.Marshal(value)
	require.NoError(t, err)
	var inst any
	require.NoError(t, json.Unmarshal(b, &inst))
	require.NoError(t, sch.Validate(inst), "%s's result must validate against its output schema: %s", tool.name, b)
}

func getThing(t *testing.T, database *db.DB, id string) db.Thing {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	thing, err := db.GetThing(conn, id)
	require.NoError(t, err)
	return thing
}

// Writes over MCP record the request's clientInfo as the actor and no
// session, however the server process's environment reads; a new thing is
// stamped with the connection's project and records the agent, not the
// server's cwd or git repo.
func TestMCPWritesRecordTheClientNotTheServerProcess(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "server-process")
	t.Setenv("CLAUDE_CODE_SESSION_ID", "5e55105e-0000-0000-0000-000000000000")
	t.Setenv("THINGS_PROJECT", "project:server-cwd")
	database := mcpTestDB(t)

	created := mustCall(t, database, projectA, claudeCode, "new", `{"title":"from mcp","fields":"all"}`)
	require.Len(t, created, 1)
	id := created[0]["id"].(string)

	thing := getThing(t, database, id)
	assert.Equal(t, "claude-code/2.1.284", thing.CreatedBy)
	assert.Empty(t, thing.CreatedSession, "MCP writes record no session")
	assert.Equal(t, projectA.Scopes, thing.Scopes, "new stamps the connection's project, not the server's")
	assert.JSONEq(t, `"claude-code"`, string(thing.Properties["agent"]))
	for _, key := range []string{"cwd", "git_dir", "worktree", "git_remote"} {
		assert.NotContains(t, thing.Properties, key, "the server's %s describes the server, not the client", key)
	}

	mustCall(t, database, projectA, &mcp.Implementation{Name: "pi", Version: "0.99.1"}, "update", `{"id":"`+id+`","title":"edited"}`)
	thing = getThing(t, database, id)
	assert.Equal(t, "pi/0.99.1", thing.UpdatedBy, "each request's client is its own actor")
	assert.Empty(t, thing.UpdatedSession)

	comment := mustCall(t, database, projectA, claudeCode, "comment", `{"id":"`+id+`","body":"noted","fields":"all"}`)
	assert.Equal(t, "claude-code/2.1.284", comment[0]["created_by"])
	assert.NotContains(t, comment[0], "session")

	mustCall(t, database, projectA, nil, "update", `{"id":"`+id+`","title":"anonymous"}`)
	assert.Equal(t, "unknown", getThing(t, database, id).UpdatedBy, "clientInfo is optional; without it the actor is unknown")
}

// The connection's project is what a query defaults to. A thing addressed by
// id resolves wherever it lives, as it does on the CLI.
func TestMCPQueriesDefaultToTheConnectionsProject(t *testing.T) {
	database := mcpTestDB(t)
	inA := readyPlan(t, database, projectA, "in alpha")
	inB := readyPlan(t, database, projectB, "in beta")
	assert.Equal(t, projectB.Scopes, getThing(t, database, inB).Scopes)

	ids := func(lines []map[string]any) []string {
		var out []string
		for _, l := range lines {
			out = append(out, l["id"].(string))
		}
		return out
	}
	assert.Equal(t, []string{inA}, ids(mustCall(t, database, projectA, claudeCode, "list", `{"fields":"slim"}`)))
	assert.Equal(t, []string{inB}, ids(mustCall(t, database, projectB, claudeCode, "list", `{"filter":{"status":"open"},"fields":"slim"}`)))
	assert.Equal(t, []string{inA}, ids(mustCall(t, database, projectA, claudeCode, "ready", `{"fields":"slim"}`)))

	assert.Equal(t, []string{inB}, ids(mustCall(t, database, projectA, claudeCode, "show", `{"ids":["`+inB+`"],"fields":"slim"}`)),
		"show by id is not bounded by the project")
	text, isErr := callToolFor(t, database, projectA, claudeCode, "tree", `{"ids":["`+inB+`"]}`)
	assert.True(t, isErr, "tree keeps the CLI's guard on a root outside the project")
	assert.Contains(t, text, "is not in the active project")
	assert.Contains(t, text, "this MCP connection works only in project md/alpha", "the refusal says what's true over MCP")
	assert.NotContains(t, text, "--project", "an MCP connection has no project flags to pass")
	assert.NotContains(t, text, "--all-projects")
}

// readyPlan creates a plan in p whose one goal is approved, so it is ready.
func readyPlan(t *testing.T, database *db.DB, p web.Project, title string) string {
	t.Helper()
	id := mustCall(t, database, p, claudeCode, "new",
		`{"title":"`+title+`","type":"plan","goals":[{"outcome":"o","verification":"v"}]}`)[0]["id"].(string)
	goals := mustCall(t, database, p, claudeCode, "show", `{"ids":["`+id+`"],"fields":"goals"}`)[0]["goals"].([]any)
	goal := goals[0].(map[string]any)["id"].(string)
	mustCall(t, database, p, claudeCode, "update", `{"id":"`+id+`","goals":[{"id":"`+goal+`","stamp":{"verdict":"approved"}}]}`)
	return id
}

// A claim over MCP is held by a token the model passes back: re-claiming with
// it is idempotent, claiming without it is refused, and release takes it.
func TestMCPClaimsAreHeldByToken(t *testing.T) {
	database := mcpTestDB(t)
	one := mustCall(t, database, projectA, claudeCode, "new", `{"title":"one"}`)[0]["id"].(string)
	two := mustCall(t, database, projectA, claudeCode, "new", `{"title":"two"}`)[0]["id"].(string)

	claims := mustCall(t, database, projectA, claudeCode, "claim", `{"ids":["`+one+`","`+two+`"]}`)
	require.Len(t, claims, 2)
	token, _ := claims[0]["token"].(string)
	require.NotEmpty(t, token, "a claim with no token mints one")
	assert.Equal(t, token, claims[1]["token"], "one call's claims share the token it minted")
	assert.Equal(t, "claude-code/2.1.284", claims[0]["claimed_by"])
	validateOutputValue(t, "claim", claims[0])

	text, isErr := callToolFor(t, database, projectA, claudeCode, "claim", `{"ids":["`+one+`"]}`)
	assert.True(t, isErr)
	assert.Contains(t, text, `"claim_held"`, "claiming without the token is refused")

	again := mustCall(t, database, projectA, claudeCode, "claim", `{"ids":["`+one+`"],"token":"`+token+`"}`)
	assert.Equal(t, token, again[0]["token"], "re-claiming with the token is idempotent")

	shown, _ := callToolFor(t, database, projectA, claudeCode, "show", `{"ids":["`+one+`"],"fields":"all"}`)
	assert.NotContains(t, shown, token, "show never reveals a token")

	released := mustCall(t, database, projectA, claudeCode, "release", `{"ids":["`+one+`"],"token":"`+token+`"}`)
	validateOutputValue(t, "release", released[0])
	mustCall(t, database, projectA, claudeCode, "release", `{"ids":["`+two+`"]}`) // by id alone, as after a lost token
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	for _, id := range []string{one, two} {
		_, held, err := db.GetClaim(conn, id)
		require.NoError(t, err)
		assert.False(t, held, "%s released", id)
	}
}

// The executing procedure holds a run's claims with one token and finds them
// again through ready's include_claimed: a later claim passes the first
// claim's token, and claiming a row with that token tells the run it's its own.
func TestMCPRunHoldsItsClaimsByOneToken(t *testing.T) {
	database := mcpTestDB(t)
	one := readyPlan(t, database, projectA, "one")
	two := readyPlan(t, database, projectA, "two")

	token := mustCall(t, database, projectA, claudeCode, "claim", `{"ids":["`+one+`"]}`)[0]["token"].(string)
	later := mustCall(t, database, projectA, claudeCode, "claim", `{"ids":["`+two+`"],"token":"`+token+`"}`)
	assert.Equal(t, token, later[0]["token"], "a later claim holds its thing under the run's token")

	plain, _ := callToolFor(t, database, projectA, claudeCode, "ready", `{}`)
	assert.NotContains(t, plain, one, "plain ready leaves claimed work out")

	rows := mustCall(t, database, projectA, claudeCode, "ready", `{"include_claimed":true}`)
	ids := map[string]map[string]any{}
	for _, row := range rows {
		ids[row["id"].(string)] = row
		validateOutputValue(t, "ready", row)
	}
	require.Contains(t, ids, one)
	assert.Equal(t, true, ids[one]["claimed"])
	assert.NotEmpty(t, ids[one]["claimed_at"])

	mustCall(t, database, projectA, claudeCode, "claim", `{"ids":["`+one+`","`+two+`"],"token":"`+token+`"}`)
	text, isErr := callToolFor(t, database, projectA, claudeCode, "claim", `{"ids":["`+one+`"],"token":"`+db.NewClaimToken()+`"}`)
	assert.True(t, isErr)
	assert.Contains(t, text, `"claim_held"`, "another token finds the run's claim held")
}

// A prose field's {"@file": path} would read the server's disk, so the tools
// neither advertise it nor accept it.
func TestMCPToolsRefuseFileRefs(t *testing.T) {
	for _, tool := range mcpTools() {
		b, err := json.Marshal(tool.input)
		require.NoError(t, err)
		assert.NotContains(t, string(b), "@file", "%s advertises a file ref", tool.name)
	}

	database := mcpTestDB(t)
	text, isErr := callToolFor(t, database, projectA, claudeCode, "new", `{"title":"t","body":{"@file":"/etc/hosts"}}`)
	assert.True(t, isErr)
	assert.Contains(t, text, `"code":"validation"`)
	assert.Empty(t, mustCall(t, database, projectA, claudeCode, "list", `{}`), "nothing was created")
}

// A connection's project is its whole scope: new and apply's ops don't
// advertise scopes, and a call that sets them anyway is refused with nothing
// created. The CLI's published schema keeps scopes.
func TestMCPWritesRefuseScopes(t *testing.T) {
	assert.NotContains(t, propertiesOf(t, mcpToolNamed(t, "new").input), "scopes")
	branches, ok := mcpToolNamed(t, "apply").input["properties"].(map[string]any)["ops"].(map[string]any)["items"].(map[string]any)["oneOf"].([]any)
	require.True(t, ok, "apply's ops are a oneOf of op branches")
	for _, b := range branches {
		assert.NotContains(t, propertiesOf(t, b.(map[string]any)), "scopes")
	}
	cli, ok := schema.For("new")
	require.True(t, ok)
	assert.Contains(t, propertiesOf(t, cli.Input), "scopes", "the CLI's new still takes scopes")

	database := mcpTestDB(t)
	for name, tt := range map[string]struct{ tool, args, field string }{
		"new":          {"new", `{"title":"elsewhere","scopes":["git:github.com/acme/beta"]}`, `"field":"scopes"`},
		"apply new op": {"apply", `{"ops":[{"op":"new","title":"fine"},{"op":"new","title":"elsewhere","scopes":["project:beta"]}]}`, `"field":"ops[1].scopes"`},
	} {
		text, isErr := callToolFor(t, database, projectA, claudeCode, tt.tool, tt.args)
		assert.True(t, isErr, name)
		assert.Contains(t, text, `"code":"validation"`, name)
		assert.Contains(t, text, tt.field, name)
		assert.Contains(t, text, "scopes is not taken over MCP", name)
		assert.Contains(t, text, "md/alpha", name)
	}
	assert.Empty(t, mustCall(t, database, projectA, claudeCode, "list", `{}`), "nothing was created")
	assert.Empty(t, mustCall(t, database, projectB, claudeCode, "list", `{}`), "nothing was created")
}

// A client that renders a tool's input as a TypeScript type (pi's codemode)
// renders allOf as the intersection of its parts and an if/then part as
// unknown, so no tool input carries them, nor the reserved keys an open map
// declares. new's input and each of apply's ops are typed objects, and new's
// goals don't offer the fields that only name an existing goal. The published
// schemas the CLI validates against keep all of it.
func TestMCPToolInputsCarryOnlyTypes(t *testing.T) {
	for _, tool := range mcpTools() {
		b, err := json.Marshal(tool.input)
		require.NoError(t, err)
		for _, k := range []string{`"allOf":`, `"if":`, `"then":`, `"else":`} {
			assert.NotContains(t, string(b), k, tool.name)
		}
		eachSchema(tool.input, func(s map[string]any) {
			if s["additionalProperties"] == true {
				assert.NotContains(t, s, "properties", "%s: an open map declares no keys", tool.name)
			}
		})
	}

	newInput := mcpToolNamed(t, "new").input
	assert.Equal(t, "object", newInput["type"])
	assert.Subset(t, slices.Collect(maps.Keys(propertiesOf(t, newInput))), []string{"title", "type", "status", "message", "goals"})
	goal := propertiesOf(t, newInput)["goals"].(map[string]any)["items"].(map[string]any)
	assert.ElementsMatch(t, []string{"outcome", "verification", "position"}, slices.Collect(maps.Keys(propertiesOf(t, goal))))

	ops := mcpToolNamed(t, "apply").input["properties"].(map[string]any)["ops"].(map[string]any)["items"].(map[string]any)["oneOf"].([]any)
	var names []any
	for _, op := range ops {
		props := propertiesOf(t, op.(map[string]any))
		names = append(names, props["op"].(map[string]any)["const"])
	}
	assert.Equal(t, []any{"new", "update", "link", "unlink", "delete"}, names)

	for _, cmd := range []string{"new", "update", "apply"} {
		c, ok := schema.For(cmd)
		require.True(t, ok)
		b, err := json.Marshal(c.Input)
		require.NoError(t, err)
		assert.Contains(t, string(b), `"allOf":`, "the published %s schema keeps its rules", cmd)
	}
}

// The rules a tool input leaves out are still the server's: each command
// validates what it's given against its published schema.
func TestMCPWritesEnforceTheRulesTheirInputsLeaveOut(t *testing.T) {
	database := mcpTestDB(t)
	for name, tt := range map[string]struct{ tool, args, want string }{
		"new, closed without a message": {"new", `{"title":"t","status":"done"}`,
			`"field":"message"`},
		"an apply new op, closed without a message": {"apply", `{"ops":[{"op":"new","title":"t","status":"canceled"}]}`,
			`"field":"message"`},
		"new, with a reserved property": {"new", `{"title":"t","properties":{"title":"x"}}`,
			`"field":"properties.title"`},
		"an apply new op, with a reserved property": {"apply", `{"ops":[{"op":"new","title":"t","properties":{"status":"x"}}]}`,
			`"field":"properties.status"`},
		"new, with a blank subtype": {"new", `{"title":"t","subtype":"  "}`,
			`"field":"subtype"`},
		"new, with a goal naming an id": {"new", `{"title":"t","type":"plan","goals":[{"id":"g","outcome":"o","verification":"v"}]}`,
			`"field":"goals.0.id"`},
	} {
		text, isErr := callToolFor(t, database, projectA, claudeCode, tt.tool, tt.args)
		assert.True(t, isErr, name)
		assert.Contains(t, text, `"code":"validation"`, name)
		assert.Contains(t, text, tt.want, name)
	}
	assert.Empty(t, mustCall(t, database, projectA, claudeCode, "list", `{}`), "nothing was created")

	id := mustCall(t, database, projectA, claudeCode, "new", `{"title":"open"}`)[0]["id"].(string)
	text, isErr := callToolFor(t, database, projectA, claudeCode, "update", `{"id":"`+id+`","status":"done"}`)
	assert.True(t, isErr)
	assert.Contains(t, text, `"field":"message"`)
	assert.Equal(t, db.StatusOpen, getThing(t, database, id).Status)
}

// A tool's output schema types the fields a call returns when it omits
// fields, and admits the rest: a call without fields gets back only fields
// its output schema names. show returns every field by default and types
// only the working view the other reads return.
func TestMCPOutputSchemasTypeTheDefaultFields(t *testing.T) {
	database := mcpTestDB(t)
	plan := readyPlan(t, database, projectA, "plan")
	child := mustCall(t, database, projectA, claudeCode, "new", `{"title":"child"}`)[0]["id"].(string)
	edge := `{"source":"` + child + `","target":"` + plan + `","type":"child_of"}`

	results := map[string][]map[string]any{
		"new":     mustCall(t, database, projectA, claudeCode, "new", `{"title":"another"}`),
		"comment": mustCall(t, database, projectA, claudeCode, "comment", `{"id":"`+child+`","body":"c"}`),
		"link":    mustCall(t, database, projectA, claudeCode, "link", edge),
		"update":  mustCall(t, database, projectA, claudeCode, "update", `{"id":"`+child+`","title":"child, edited"}`),
		"list":    mustCall(t, database, projectA, claudeCode, "list", `{}`),
		"tree":    mustCall(t, database, projectA, claudeCode, "tree", `{"ids":["`+plan+`"]}`),
		"ready":   mustCall(t, database, projectA, claudeCode, "ready", `{}`),
		"apply": mustCall(t, database, projectA, claudeCode, "apply", `{"ops":[`+
			`{"op":"new","title":"batched","ref":"$b"},{"op":"link","source":"$b","target":"`+plan+`","type":"child_of"}]}`),
		"unlink": mustCall(t, database, projectA, claudeCode, "unlink", edge),
		"delete": mustCall(t, database, projectA, claudeCode, "delete", `{"id":"`+child+`"}`),
	}
	for tool, got := range results {
		out := mcpToolNamed(t, tool).output
		if items, ok := out["properties"].(map[string]any)["items"].(map[string]any); ok {
			out = items["items"].(map[string]any)
		}
		shapes := []any{out}
		if anyOf, ok := out["anyOf"].([]any); ok {
			shapes = anyOf
		}
		require.NotEmpty(t, got, tool)
		for _, result := range got {
			typed := false
			for _, shape := range shapes {
				props := propertiesOf(t, shape.(map[string]any))
				if len(props) > 0 && isSubset(slices.Collect(maps.Keys(result)), props) {
					typed = true
				}
			}
			assert.True(t, typed, "%s returned fields its output schema doesn't type: %v", tool, slices.Sorted(maps.Keys(result)))
		}
	}
}

func isSubset(keys []string, props map[string]any) bool {
	for _, k := range keys {
		if _, ok := props[k]; !ok {
			return false
		}
	}
	return true
}

func propertiesOf(t *testing.T, s map[string]any) map[string]any {
	t.Helper()
	props, ok := s["properties"].(map[string]any)
	require.True(t, ok, "schema has properties")
	return props
}

// One tool per agent-facing command, each described by its command's
// published schema.
func TestMCPToolsAreTheAgentCommands(t *testing.T) {
	var names []string
	for _, tool := range mcpTools() {
		names = append(names, tool.name)
		c, ok := schema.For(tool.name)
		require.True(t, ok)
		assert.Equal(t, c.Description, tool.description)
		assert.NotEmpty(t, tool.description)
	}
	assert.ElementsMatch(t, []string{
		"new", "comment", "show", "list", "update", "delete", "link", "unlink",
		"apply", "tree", "ready", "claim", "release",
	}, names, "no schema tool: each tool advertises its own schemas")
}

// The list tool validates its filter against the published filter schema,
// which the CLI's --filter never had to pass, so every key the CLI decodes
// must be in it.
func TestMCPListAcceptsEveryCLIFilterKey(t *testing.T) {
	filter := `{"status":"open","type":["plan"],"unparented":true,"stale":true,"frontier":["ready"],` +
		`"subtype":["question"],"search":"x","tags":["a"],"properties":{"k":"v"}}`
	var params db.ListParams
	require.NoError(t, parseListJSON(filter, &params), "precondition: the CLI accepts the filter")

	database := mcpTestDB(t)
	mustCall(t, database, projectA, claudeCode, "list", `{"filter":`+filter+`}`)
}

// Every tool's result, with each fields selection it takes, validates against
// the output schema it advertises (mustCall checks each one).
func TestMCPEveryToolResultValidatesAgainstItsOutputSchema(t *testing.T) {
	database := mcpTestDB(t)
	called := map[string]bool{}
	call := func(name, args string) []map[string]any {
		t.Helper()
		called[name] = true
		return mustCall(t, database, projectA, claudeCode, name, args)
	}
	// selections are the fields a tool that takes them is called with: the
	// default, all, and slim. withFields adds one to a call's arguments.
	selections := []string{"", "all", "slim"}
	withFields := func(args, fields string) string {
		if fields == "" {
			return args
		}
		return strings.TrimSuffix(args, "}") + `,"fields":"` + fields + `"}`
	}

	plan := readyPlan(t, database, projectA, "plan")
	child := call("new", `{"title":"child","body":"do it"}`)[0]["id"].(string)
	edge := `{"source":"` + child + `","target":"` + plan + `","type":"child_of"}`
	for _, fields := range selections {
		call("new", withFields(`{"title":"new","body":"b"}`, fields))
		call("link", withFields(edge, fields))
		call("unlink", withFields(edge, fields))
	}
	call("link", edge)

	for _, fields := range selections {
		call("comment", withFields(`{"id":"`+child+`","body":"a comment"}`, fields))
		call("update", withFields(`{"id":"`+child+`","title":"child, edited"}`, fields))
		call("show", withFields(`{"ids":["`+plan+`","`+child+`"]}`, fields))
		call("list", withFields(`{"filter":{"status":"open"}}`, fields))
		call("tree", withFields(`{"ids":["`+plan+`"]}`, fields))
		call("ready", withFields(`{"targets":["`+plan+`"]}`, fields))
		call("apply", withFields(`{"ops":[`+
			`{"op":"new","title":"batched","ref":"$b"},`+
			`{"op":"link","source":"$b","target":"`+plan+`","type":"child_of"},`+
			`{"op":"update","id":"$b","title":"batched, edited"}]}`, fields))
		id := call("new", `{"title":"doomed"}`)[0]["id"].(string)
		call("delete", withFields(`{"id":"`+id+`"}`, fields))
	}

	token := call("claim", `{"ids":["`+plan+`"]}`)[0]["token"].(string)
	call("claim", `{"ids":["`+plan+`"],"token":"`+token+`"}`)
	call("release", `{"ids":["`+plan+`"],"token":"`+token+`"}`)

	deleted := call("delete", `{"id":"`+plan+`","fields":"all"}`)[0]
	assert.NotEmpty(t, deleted["effects"], "the plan's delete cascades to its children, so effects are checked too")

	for _, tool := range mcpTools() {
		assert.True(t, called[tool.name], "%s was not exercised", tool.name)
	}
}

// A tool whose command can print several lines returns {"items":[...]} for
// none, one, and several results alike; a tool whose command prints one line
// returns that object. A failed call carries its error as text only.
func TestMCPToolsWithSeveralResultsAlwaysReturnItems(t *testing.T) {
	database := mcpTestDB(t)

	text, isErr := callToolFor(t, database, projectA, claudeCode, "list", `{}`)
	require.False(t, isErr)
	assert.JSONEq(t, `{"items":[]}`, text, "no results is an empty list, not null")

	one := mustCall(t, database, projectA, claudeCode, "new", `{"title":"one","fields":"slim"}`)
	require.Len(t, one, 1)
	a := one[0]["id"].(string)
	text, _ = callToolFor(t, database, projectA, claudeCode, "new", `{"title":"two","fields":"id"}`)
	var created map[string]any
	require.NoError(t, json.Unmarshal([]byte(text), &created))
	assert.NotContains(t, created, "items", "a one-line command returns its object")
	b := created["id"].(string)

	for _, c := range []struct{ tool, args string }{
		{"show", `{"ids":["` + a + `"]}`},
		{"list", `{"filter":{"search":"one"}}`},
		{"tree", `{"ids":["` + a + `"]}`},
		{"claim", `{"ids":["` + a + `"]}`},
		{"release", `{"ids":["` + a + `"]}`},
		{"apply", `{"ops":[{"op":"update","id":"` + a + `","title":"one, edited"}]}`},
	} {
		assert.Len(t, mustCall(t, database, projectA, claudeCode, c.tool, c.args), 1, "%s with one result", c.tool)
	}
	assert.Len(t, mustCall(t, database, projectA, claudeCode, "show", `{"ids":["`+a+`","`+b+`"]}`), 2)
	assert.Len(t, mustCall(t, database, projectA, claudeCode, "list", `{}`), 2)
	assert.Len(t, mustCall(t, database, projectA, claudeCode, "tree", `{"ids":["`+a+`","`+b+`"]}`), 2)
	assert.Len(t, mustCall(t, database, projectA, claudeCode, "claim", `{"ids":["`+a+`","`+b+`"]}`), 2)
	assert.Len(t, mustCall(t, database, projectA, claudeCode, "release", `{"ids":["`+a+`","`+b+`"]}`), 2)
	assert.Len(t, mustCall(t, database, projectA, claudeCode, "apply",
		`{"ops":[{"op":"update","id":"`+a+`","title":"x"},{"op":"update","id":"`+b+`","title":"y"}]}`), 2)
	assert.Len(t, mustCall(t, database, projectB, claudeCode, "ready", `{}`), 0)
	readyPlan(t, database, projectB, "ready")
	assert.Len(t, mustCall(t, database, projectB, claudeCode, "ready", `{}`), 1)

	res := callTool(context.Background(), database, projectA, claudeCode, mcpToolNamed(t, "show"), json.RawMessage(`{"ids":["`+a+`","nope"]}`))
	assert.True(t, res.IsError)
	assert.Nil(t, res.StructuredContent, "a failed call has no structured result")
	assert.Contains(t, res.Content[0].(*mcp.TextContent).Text, `"input":"nope"`)
}
