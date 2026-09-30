package main

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/config"
	"github.com/michaeldwan/things/prime"
)

// primeConfig maps md/things and configures the values prime renders, one of
// them only for claude-code.
const primeConfig = `{"owner":"md","projects":{"things":["git:github.com/acme/things"]},` +
	`"models":{"standard":"std-model"},` +
	`"hooks":{"after_task":"run the task review","after_run":"run the branch review"},` +
	`"harness":{"claude-code":{"models":{"large":"cc-large-model"}}}}`

// metaFor is the _meta a 2026-07-28 client named name/version sends.
func metaFor(name, version string) string {
	return `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",` +
		`"io.modelcontextprotocol/clientInfo":{"name":"` + name + `","version":"` + version + `"},` +
		`"io.modelcontextprotocol/clientCapabilities":{}}`
}

type promptResult struct {
	Messages []struct {
		Role    string `json:"role"`
		Content struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	} `json:"messages"`
}

// getPrompt sends prompts/get for name with args as meta's client and returns
// the one message's text, or the JSON-RPC error.
func getPrompt(t *testing.T, url, meta, name, args string) (string, *rpcResponse) {
	t.Helper()
	_, resp := postMCP(t, url,
		`{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"`+name+`","arguments":`+args+`,`+meta+`}}`,
		modernHeaders("prompts/get", name))
	if resp.Error != nil {
		return "", &resp
	}
	var res promptResult
	require.NoError(t, json.Unmarshal(resp.Result, &res))
	require.Len(t, res.Messages, 1)
	assert.Equal(t, "user", res.Messages[0].Role)
	assert.Equal(t, "text", res.Messages[0].Content.Type)
	return res.Messages[0].Content.Text, nil
}

// callPrimeTool calls the prime tool with args as meta's client and returns
// the result's text and whether it is an error.
func callPrimeTool(t *testing.T, url, meta, args string) (string, bool) {
	t.Helper()
	_, resp := postMCP(t, url,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"prime","arguments":`+args+`,`+meta+`}}`,
		modernHeaders("tools/call", "prime"))
	require.Nil(t, resp.Error)
	var res struct {
		IsError bool `json:"isError"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	require.NoError(t, json.Unmarshal(resp.Result, &res))
	require.Len(t, res.Content, 1)
	return res.Content[0].Text, res.IsError
}

// renderedFor is a topic as the MCP surface renders it for harness with the
// values primeConfig resolves to, for comparing a served topic against.
func renderedFor(t *testing.T, topic, harness string) string {
	t.Helper()
	var cfg config.Config
	require.NoError(t, json.Unmarshal([]byte(primeConfig), &cfg))
	out, err := renderTopic(topic, harness, cfg.Resolve(harness))
	require.NoError(t, err)
	return out
}

// server/discover carries the MCP header and a context block naming the
// connection's owner and project and the requesting agent. It names the
// agent, so it is cached privately.
func TestMCPDiscoverInstructions(t *testing.T) {
	url := serveMCPWithConfig(t, primeConfig)

	_, resp := postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{`+metaFor("claude-code", "2.1.284")+`}}`,
		modernHeaders("server/discover", ""))
	require.Nil(t, resp.Error)
	var d struct {
		Instructions string `json:"instructions"`
		CacheScope   string `json:"cacheScope"`
		Capabilities struct{ Prompts, Tools map[string]any }
	}
	require.NoError(t, json.Unmarshal(resp.Result, &d))

	want, err := renderMCPInstructions("claude-code", mcpPrimeContext{Owner: "md", Project: "things", Agent: "claude-code/2.1.284"})
	require.NoError(t, err)
	assert.Equal(t, want, d.Instructions)
	assert.Contains(t, d.Instructions, "  owner:   md\n  project: things\n  agent:   claude-code/2.1.284\n")
	for _, cli := range []string{"--body", "@file"} {
		assert.NotContains(t, d.Instructions, cli)
	}
	assert.Equal(t, "private", d.CacheScope, "instructions name the agent")
	assert.NotNil(t, d.Capabilities.Prompts, "discover advertises prompts")
	assert.NotNil(t, d.Capabilities.Tools)

	_, resp = postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{`+metaFor("pi", "0.99.1")+`}}`,
		modernHeaders("server/discover", ""))
	require.Nil(t, resp.Error)
	require.NoError(t, json.Unmarshal(resp.Result, &d))
	assert.Contains(t, d.Instructions, "  agent:   pi/0.99.1\n", "each request's instructions name its own agent")
}

// Claude Code keeps the first 2,048 characters of a server's instructions,
// counted as JavaScript counts a string's length, so the whole instructions,
// context block included, fit within that for an owner, project and agent
// longer than any this server is likely to be configured with: owner and
// project at GitHub's limits for a user and a repository name.
func TestMCPInstructionsFitClaudeCode(t *testing.T) {
	for _, harness := range primeHarnesses {
		out, err := renderMCPInstructions(harness, mcpPrimeContext{
			Owner:   strings.Repeat("o", 39),
			Project: strings.Repeat("p", 100),
			Agent:   "some-agent-harness-name/12.345.6789-beta.1",
		})
		require.NoError(t, err)
		assert.LessOrEqual(t, len(utf16.Encode([]rune(out))), mcpInstructionsLimit, harness)
	}
}

// The harness is the clientInfo name when it names one: Claude Code sends
// "claude-code" and pi sends "pi". Any other client, or none, gets none.
func TestMCPHarness(t *testing.T) {
	for name, want := range map[string]string{
		"claude-code": "claude-code",
		"pi":          "pi",
		"some-client": "",
		"":            "",
	} {
		assert.Equal(t, want, mcpHarness(&mcp.Implementation{Name: name, Version: "1"}), name)
	}
	assert.Empty(t, mcpHarness(nil))
}

// The instructions say how a human starts execute, planning and triage on
// the client's harness: as MCP prompts on Claude Code and any client that
// isn't a known harness, and with the things skills on pi, which has no
// prompt support. pi speaks 2025-11-25, so it reads them from initialize.
func TestMCPInstructionsSayHowProceduresStart(t *testing.T) {
	url := serveMCPWithConfig(t, primeConfig)
	const asPrompt = "A human starts `execute`, `planning`, or `triage` as a prompt."
	piSkills := []string{"`/skill:things-execute <ids>`", "`/skill:things-planning`", "`/skill:things-triage`"}

	_, pi := initializeLegacy(t, url, "pi", "0.99.1")
	want, err := renderMCPInstructions("pi", mcpPrimeContext{Owner: "md", Project: "things", Agent: "pi/0.99.1"})
	require.NoError(t, err)
	assert.Equal(t, want, pi["instructions"])
	for _, skill := range piSkills {
		assert.Contains(t, want, skill)
	}
	assert.NotContains(t, want, asPrompt)
	assert.NotContains(t, want, "{{", "no unrendered template")

	for _, client := range []string{"claude-code", "some-client"} {
		_, init := initializeLegacy(t, url, client, "1")
		instructions, ok := init["instructions"].(string)
		require.True(t, ok, client)
		assert.Contains(t, instructions, asPrompt, client)
		assert.NotContains(t, instructions, "/skill:", client)
	}
}

// pi gets every topic rendered for pi: executing with the executing.pi.md
// fragment and the configured values, and planning with pi's question-tool
// note. pi speaks 2025-11-25, so it calls prime in a session.
func TestMCPPrimeToolRendersForPi(t *testing.T) {
	url := serveMCPWithConfig(t, primeConfig)
	session, _ := initializeLegacy(t, url, "pi", "0.99.1")
	load := func(topic string) string {
		_, call := postMCP(t, url,
			`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"prime","arguments":{"topic":"`+topic+`"}}}`,
			legacyHeaders(session))
		return toolText(t, call)
	}

	for _, topic := range prime.Topics {
		assert.Equal(t, renderedFor(t, topic, "pi"), load(topic), topic)
	}

	fragment, err := prime.FS.ReadFile("executing.pi.md")
	require.NoError(t, err)
	heading, _, _ := strings.Cut(strings.TrimSpace(string(fragment)), "\n")
	executing := load("executing")
	assert.Contains(t, executing, heading, "pi gets its executing fragment")
	assert.Contains(t, executing, "The model lever is the extension's model parameter", "the fragment renders with the configured model")
	assert.Contains(t, executing, "`std-model`")
	assert.NotContains(t, executing, "cc-large-model", "claude-code's override is not pi's")
	assert.NotContains(t, executing, "## Claude Code: the Workflow tool")

	assert.Contains(t, load("planning"), "On pi that tool comes from an extension")
}

// execute, planning and triage are prompts; execute requires the ids.
func TestMCPListsProcedurePrompts(t *testing.T) {
	url := serveMCPWithConfig(t, primeConfig)
	_, resp := postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"prompts/list","params":{`+mcpMeta+`}}`,
		modernHeaders("prompts/list", ""))
	require.Nil(t, resp.Error)
	var l struct {
		Prompts []mcp.Prompt `json:"prompts"`
	}
	require.NoError(t, json.Unmarshal(resp.Result, &l))
	byName := map[string]mcp.Prompt{}
	for _, p := range l.Prompts {
		byName[p.Name] = p
		assert.NotEmpty(t, p.Description, p.Name)
	}
	assert.ElementsMatch(t, []string{"execute", "planning", "triage"}, keysOf(byName))
	require.Len(t, byName["execute"].Arguments, 1)
	assert.Equal(t, "ids", byName["execute"].Arguments[0].Name)
	assert.True(t, byName["execute"].Arguments[0].Required)
	assert.Empty(t, byName["planning"].Arguments)
	assert.Empty(t, byName["triage"].Arguments)
}

func keysOf[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

// execute returns the executing topic, rendered for the caller's harness with
// the server's config, followed by the ids it was given.
func TestMCPExecutePrompt(t *testing.T) {
	url := serveMCPWithConfig(t, primeConfig)

	text, rpcErr := getPrompt(t, url, metaFor("claude-code", "2.1.284"), "execute", `{"ids":"aaaa1111, bbbb2222"}`)
	require.Nil(t, rpcErr)
	topic := renderedFor(t, "executing", "claude-code")
	assert.Equal(t, topic+"\n## Given ids\n\naaaa1111\nbbbb2222\n", text)
	assert.Contains(t, text, "## Claude Code: the Workflow tool", "claude-code gets its fragment")
	assert.Contains(t, text, "`cc-large-model`", "the claude-code override from config.json")
	assert.Contains(t, text, "`std-model`")
	assert.Contains(t, text, "run the branch review", "after_run from config.json")
	assert.Contains(t, text, "the `implementing` topic from the `prime` tool")

	other, rpcErr := getPrompt(t, url, metaFor("some-client", "1"), "execute", `{"ids":"aaaa1111"}`)
	require.Nil(t, rpcErr)
	assert.Equal(t, renderedFor(t, "executing", "")+"\n## Given ids\n\naaaa1111\n", other,
		"a client that isn't a known harness gets no fragment")
	assert.NotContains(t, other, "Claude Code")

	_, rpcErr = getPrompt(t, url, mcpMeta, "execute", `{}`)
	require.NotNil(t, rpcErr, "execute without ids is refused")
	assert.Contains(t, rpcErr.Error.Message, "ids")
}

// planning and triage take no arguments and render for the caller's harness.
func TestMCPPlanningAndTriagePrompts(t *testing.T) {
	url := serveMCPWithConfig(t, primeConfig)
	for _, name := range []string{"planning", "triage"} {
		text, rpcErr := getPrompt(t, url, mcpMeta, name, `{}`)
		require.Nil(t, rpcErr, name)
		assert.Equal(t, renderedFor(t, name, "claude-code"), text, name)
	}
	planning, _ := getPrompt(t, url, mcpMeta, "planning", `{}`)
	assert.Contains(t, planning, "the `AskUserQuestion` tool", "planning names Claude Code's question tool")
}

// The prime tool returns any topic rendered as the prompts are, and an error
// for no topic or one naming the topics for an unknown one.
func TestMCPPrimeTool(t *testing.T) {
	url := serveMCPWithConfig(t, primeConfig)
	cc := metaFor("claude-code", "2.1.284")

	for _, topic := range prime.Topics {
		text, isErr := callPrimeTool(t, url, cc, `{"topic":"`+topic+`"}`)
		require.False(t, isErr, "%s: %s", topic, text)
		assert.Equal(t, renderedFor(t, topic, "claude-code"), text, topic)
		for _, cli := range []string{"--body", "@file"} {
			assert.NotContains(t, text, cli, topic)
		}
	}
	implementing, _ := callPrimeTool(t, url, cc, `{"topic":"implementing"}`)
	assert.Contains(t, implementing, "run the task review", "after_task from config.json")

	text, isErr := callPrimeTool(t, url, cc, `{}`)
	assert.True(t, isErr, "prime needs a topic")
	assert.Contains(t, text, `"code":"validation"`)

	text, isErr = callPrimeTool(t, url, cc, `{"topic":"nope"}`)
	assert.True(t, isErr)
	var e errorResponse
	require.NoError(t, json.Unmarshal([]byte(strings.TrimSpace(text)), &e), text)
	assert.Equal(t, "validation", e.Code)
	assert.Contains(t, e.Error, `"nope"`)
	for _, topic := range prime.Topics {
		assert.Contains(t, e.Error, topic, "the error names every topic")
	}

	text, isErr = callPrimeTool(t, url, cc, `{"topic":"implementing","fields":"all"}`)
	assert.True(t, isErr, "prime takes no other arguments")
	assert.Contains(t, text, `"code":"validation"`)
}

// A config.json prime can't render from fails the topics that read it, not
// the ones that don't.
func TestMCPPrimeToolReportsBadConfig(t *testing.T) {
	url := serveMCPWithConfig(t, `{"owner":"md","projects":{"things":["git:github.com/acme/things"]},"models":{"standard":"two\nlines"}}`)
	text, isErr := callPrimeTool(t, url, mcpMeta, `{"topic":"executing"}`)
	assert.True(t, isErr)
	assert.Contains(t, text, "model IDs must fit on one line")

	_, isErr = callPrimeTool(t, url, mcpMeta, `{"topic":"planning"}`)
	assert.False(t, isErr)
}
