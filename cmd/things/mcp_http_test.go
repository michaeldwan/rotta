package main

import (
	"context"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// mcpMeta is the _meta a 2026-07-28 client sends on every request.
const mcpMeta = `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",` +
	`"io.modelcontextprotocol/clientInfo":{"name":"claude-code","version":"2.1.284"},` +
	`"io.modelcontextprotocol/clientCapabilities":{}}`

type rpcResponse struct {
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int             `json:"code"`
		Message string          `json:"message"`
		Data    json.RawMessage `json:"data"`
	} `json:"error"`
}

// serveMCP runs `things serve` on a throwaway store whose config maps md/things
// to one scope, and returns the project's MCP URL.
func serveMCP(t *testing.T) string {
	t.Helper()
	return serveMCPWithConfig(t, `{"owner":"md","projects":{"things":["git:github.com/acme/things"]}}`)
}

// serveMCPWithConfig is serveMCP with the store's config.json set to cfg.
func serveMCPWithConfig(t *testing.T, cfg string) string {
	t.Helper()
	store, database := isolatedStore(t)
	port := freePort(t)
	t.Setenv("THINGS_WEB_PORT", port)
	require.NoError(t, os.WriteFile(store.ConfigPath(), []byte(cfg), 0o600))

	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- (&ServeCmd{}).Run(ctx, database, store) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-served:
		case <-time.After(6 * time.Second):
			t.Error("serve did not stop")
		}
	})

	base := "http://127.0.0.1:" + port
	require.Eventually(t, func() bool {
		resp, err := http.Get(base + "/api/version")
		if err != nil {
			return false
		}
		_ = resp.Body.Close()
		return resp.StatusCode == http.StatusOK
	}, 5*time.Second, 20*time.Millisecond, "serve should come up")
	return base + "/md/things/mcp"
}

// postMCP sends one JSON-RPC request with the given headers set on top of the
// Content-Type and Accept every client sends.
func postMCP(t *testing.T, url, body string, headers map[string]string) (*http.Response, rpcResponse) {
	t.Helper()
	resp, raw := sendMCP(t, url, body, headers)
	var out rpcResponse
	require.NoError(t, json.Unmarshal(raw, &out), "body: %s", raw)
	return resp, out
}

// sendMCP is postMCP for a response that isn't JSON-RPC: it returns the raw
// body.
func sendMCP(t *testing.T, url, body string, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url, strings.NewReader(body))
	require.NoError(t, err)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return resp, raw
}

func modernHeaders(method, name string) map[string]string {
	h := map[string]string{"MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method}
	if name != "" {
		h["Mcp-Name"] = name
	}
	return h
}

// The wiring end to end: `things serve` routes /{owner}/{project}/mcp to the
// MCP handler, which speaks 2026-07-28 statelessly and runs tools against the
// configured project.
func TestServeSpeaksMCPStatelessly(t *testing.T) {
	url := serveMCP(t)

	resp, discover := postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{`+mcpMeta+`}}`,
		modernHeaders("server/discover", ""))
	require.Nil(t, discover.Error)
	assert.Empty(t, resp.Header.Get("Mcp-Session-Id"), "a stateless server mints no session")
	var d map[string]any
	require.NoError(t, json.Unmarshal(discover.Result, &d))
	assert.Equal(t, "complete", d["resultType"])
	assert.Equal(t, []any{"2026-07-28", "2025-11-25"}, d["supportedVersions"])
	assert.Contains(t, d["instructions"], "  project: things\n")

	_, list := postMCP(t, url, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{`+mcpMeta+`}}`,
		modernHeaders("tools/list", ""))
	require.Nil(t, list.Error)
	var l struct {
		ResultType string           `json:"resultType"`
		TTLMs      *int             `json:"ttlMs"`
		CacheScope string           `json:"cacheScope"`
		Tools      []map[string]any `json:"tools"`
	}
	require.NoError(t, json.Unmarshal(list.Result, &l))
	assert.Equal(t, "complete", l.ResultType)
	assert.NotNil(t, l.TTLMs, "list results carry ttlMs")
	assert.NotEmpty(t, l.CacheScope, "list results carry cacheScope")
	assert.Len(t, l.Tools, len(mcpTools())+1, "the agent commands and prime")

	_, call := postMCP(t, url,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"new","arguments":{"title":"over http","fields":"all"},`+mcpMeta+`}}`,
		modernHeaders("tools/call", "new"))
	require.Nil(t, call.Error)
	var c struct {
		ResultType string `json:"resultType"`
		IsError    bool   `json:"isError"`
		Content    []struct {
			Text string `json:"text"`
		} `json:"content"`
		StructuredContent map[string]any `json:"structuredContent"`
	}
	require.NoError(t, json.Unmarshal(call.Result, &c))
	require.False(t, c.IsError, "%+v", c)
	assert.Equal(t, "complete", c.ResultType)
	require.Len(t, c.Content, 1)
	thing := c.StructuredContent
	assert.Equal(t, "claude-code/2.1.284", thing["created_by"])
	assert.Equal(t, []any{"git:github.com/acme/things"}, thing["scopes"])
	structured, err := json.Marshal(thing)
	require.NoError(t, err)
	assert.JSONEq(t, string(structured), c.Content[0].Text, "the text block carries the same JSON")
}

// tools/list gives every tool a title and annotations, and every command tool
// the output schema its results validate against. There is no schema tool.
func TestServeListsToolsWithOutputSchemasAndAnnotations(t *testing.T) {
	url := serveMCP(t)
	_, list := postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{`+mcpMeta+`}}`,
		modernHeaders("tools/list", ""))
	require.Nil(t, list.Error)
	var l struct {
		Tools []struct {
			Name         string         `json:"name"`
			Title        string         `json:"title"`
			OutputSchema map[string]any `json:"outputSchema"`
			Annotations  map[string]any `json:"annotations"`
		} `json:"tools"`
	}
	require.NoError(t, json.Unmarshal(list.Result, &l))

	readOnly := []string{"show", "list", "tree", "ready", "prime"}
	destructive := []string{"delete", "apply"}
	items := []string{"show", "list", "tree", "ready", "apply", "claim", "release"}
	var names []string
	for _, tool := range l.Tools {
		names = append(names, tool.Name)
		assert.NotEmpty(t, tool.Title, tool.Name)
		require.NotNil(t, tool.Annotations, tool.Name)
		if slices.Contains(readOnly, tool.Name) {
			assert.Equal(t, true, tool.Annotations["readOnlyHint"], tool.Name)
		} else {
			assert.Equal(t, false, tool.Annotations["readOnlyHint"], tool.Name)
			assert.Equal(t, slices.Contains(destructive, tool.Name), tool.Annotations["destructiveHint"], tool.Name)
		}

		if tool.Name == "prime" {
			assert.Nil(t, tool.OutputSchema, "prime returns a procedure as text")
			continue
		}
		require.NotNil(t, tool.OutputSchema, tool.Name)
		assert.Equal(t, "object", tool.OutputSchema["type"], "%s's output schema describes one object", tool.Name)
		if slices.Contains(items, tool.Name) {
			assert.Equal(t, []any{"items"}, tool.OutputSchema["required"], tool.Name)
		} else {
			assert.NotContains(t, tool.OutputSchema["properties"], "items", tool.Name)
		}
		// The published schema reached the client intact: the same one the
		// tool's results are validated against in-process.
		want, err := json.Marshal(mcpToolNamed(t, tool.Name).output)
		require.NoError(t, err)
		got, err := json.Marshal(tool.OutputSchema)
		require.NoError(t, err)
		assert.JSONEq(t, string(want), string(got), tool.Name)
	}
	assert.NotContains(t, names, "schema")
	assert.Len(t, names, len(mcpTools())+1, "the agent commands and prime")
}

// Only 2026-07-28 and 2025-11-25 are served. An initialize for another
// version, a request without the version header or a session, or one naming
// another version gets a JSON-RPC error that names both; a 2025-11-25 request
// without the session its initialize opened is refused, and so is a
// 2026-07-28 request missing a header the version requires.
func TestServeRefusesOtherMCPProtocols(t *testing.T) {
	url := serveMCP(t)
	initialize := func(version string) string {
		return `{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"` + version +
			`","capabilities":{},"clientInfo":{"name":"old","version":"1"}}}`
	}

	resp, init := postMCP(t, url, initialize("2025-06-18"), nil)
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)
	assert.Empty(t, resp.Header.Get("Mcp-Session-Id"), "a refused initialize opens no session")
	require.NotNil(t, init.Error)
	assert.Equal(t, codeInvalidParams, init.Error.Code)
	assert.Contains(t, init.Error.Message, "2026-07-28 and 2025-11-25")
	assert.JSONEq(t, `{"supported":["2026-07-28","2025-11-25"],"requested":"2025-06-18"}`, string(init.Error.Data))

	_, modernInit := postMCP(t, url, initialize("2026-07-28"), map[string]string{"MCP-Protocol-Version": "2026-07-28"})
	require.NotNil(t, modernInit.Error, "2026-07-28 has no initialize")
	assert.Contains(t, modernInit.Error.Message, "server/discover")

	resp, noHeader := postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`, nil)
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)
	require.NotNil(t, noHeader.Error)
	assert.Equal(t, codeHeaderMismatch, noHeader.Error.Code)
	assert.Contains(t, noHeader.Error.Message, "2026-07-28 and 2025-11-25")

	resp, other := postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
		map[string]string{"MCP-Protocol-Version": "2025-06-18", "Mcp-Session-Id": "whatever"})
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)
	require.NotNil(t, other.Error)
	assert.Equal(t, codeUnsupportedProtocolVersion, other.Error.Code)
	assert.Contains(t, other.Error.Message, "2026-07-28 and 2025-11-25")

	resp, noSession := postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
		map[string]string{"MCP-Protocol-Version": "2025-11-25"})
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)
	require.NotNil(t, noSession.Error)
	assert.Equal(t, codeInvalidRequest, noSession.Error.Code)
	assert.Contains(t, noSession.Error.Message, "initialize")

	resp, _ = sendMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
		legacyHeaders("no-such-session"))
	assert.Equal(t, http.StatusNotFound, resp.StatusCode, "a session this server never opened is unknown")

	resp, noName := postMCP(t, url,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list","arguments":{},`+mcpMeta+`}}`,
		modernHeaders("tools/call", ""))
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)
	require.NotNil(t, noName.Error)
	assert.Equal(t, codeHeaderMismatch, noName.Error.Code, "tools/call needs Mcp-Name")

	_, noMeta := postMCP(t, url, `{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{}}`,
		modernHeaders("tools/list", ""))
	require.NotNil(t, noMeta.Error, "a request without the required _meta is refused")
}

// legacyHeaders are the headers a 2025-11-25 client sends after initialize.
func legacyHeaders(session string) map[string]string {
	return map[string]string{"MCP-Protocol-Version": "2025-11-25", "Mcp-Session-Id": session}
}

// initializeLegacy opens a 2025-11-25 session at url as client name/version,
// as a client does: initialize, then the initialized notification on the
// session it returned. It returns the session id and the initialize result.
func initializeLegacy(t *testing.T, url, name, version string) (string, map[string]any) {
	t.Helper()
	resp, init := postMCP(t, url,
		`{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},`+
			`"clientInfo":{"name":"`+name+`","version":"`+version+`"}}}`, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Nil(t, init.Error)
	session := resp.Header.Get("Mcp-Session-Id")
	require.NotEmpty(t, session, "initialize opens a session")
	var res map[string]any
	require.NoError(t, json.Unmarshal(init.Result, &res))

	resp, _ = sendMCP(t, url, `{"jsonrpc":"2.0","method":"notifications/initialized"}`, legacyHeaders(session))
	require.Equal(t, http.StatusAccepted, resp.StatusCode)
	return session, res
}

// toolText is the text of a tools/call result that must not be an error.
func toolText(t *testing.T, call rpcResponse) string {
	t.Helper()
	require.Nil(t, call.Error)
	var c struct {
		IsError bool `json:"isError"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	require.NoError(t, json.Unmarshal(call.Result, &c))
	require.False(t, c.IsError, "%+v", c)
	require.Len(t, c.Content, 1)
	return c.Content[0].Text
}

// toolNames lists the tool names in a tools/list result.
func toolNames(t *testing.T, list rpcResponse) []string {
	t.Helper()
	require.Nil(t, list.Error)
	var l struct {
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
	}
	require.NoError(t, json.Unmarshal(list.Result, &l))
	names := make([]string, 0, len(l.Tools))
	for _, tool := range l.Tools {
		names = append(names, tool.Name)
	}
	return names
}

// A 2025-11-25 client initializes and then gets what a 2026-07-28 client
// gets: the same instructions (in the initialize result), tools and prompts.
// It sends clientInfo only in initialize, and its writes are recorded under
// that clientInfo, with no session, as a 2026-07-28 client's are.
func TestServeSpeaksMCP20251125(t *testing.T) {
	url := serveMCPWithConfig(t, primeConfig)
	legacyClient := metaFor("claude-code", "2.0.0")

	session, init := initializeLegacy(t, url, "claude-code", "2.0.0")
	assert.Equal(t, "2025-11-25", init["protocolVersion"])
	_, discover := postMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{`+legacyClient+`}}`,
		modernHeaders("server/discover", ""))
	require.Nil(t, discover.Error)
	var d map[string]any
	require.NoError(t, json.Unmarshal(discover.Result, &d))
	assert.Equal(t, []any{"2026-07-28", "2025-11-25"}, d["supportedVersions"])
	assert.Equal(t, d["instructions"], init["instructions"], "initialize carries the instructions server/discover does")
	assert.Contains(t, init["instructions"], "  agent:   claude-code/2.0.0\n")

	_, list := postMCP(t, url, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`, legacyHeaders(session))
	_, modernList := postMCP(t, url, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{`+mcpMeta+`}}`,
		modernHeaders("tools/list", ""))
	assert.Equal(t, toolNames(t, modernList), toolNames(t, list))
	assert.Len(t, toolNames(t, list), len(mcpTools())+1, "the agent commands and prime")

	_, call := postMCP(t, url,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"new","arguments":{"title":"from 2025-11-25","fields":"all"}}}`,
		legacyHeaders(session))
	var thing map[string]any
	require.NoError(t, json.Unmarshal([]byte(toolText(t, call)), &thing))
	assert.Equal(t, "claude-code/2.0.0", thing["created_by"], "the write names the initialize clientInfo")
	assert.Empty(t, thing["created_session"], "MCP writes record no session on either protocol")
	assert.Equal(t, []any{"git:github.com/acme/things"}, thing["scopes"])

	_, update := postMCP(t, url,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"update","arguments":{"id":"`+thing["id"].(string)+`","title":"edited","fields":"all"}}}`,
		legacyHeaders(session))
	require.NoError(t, json.Unmarshal([]byte(toolText(t, update)), &thing))
	assert.Equal(t, "claude-code/2.0.0", thing["updated_by"], "later requests keep the session's clientInfo")

	_, prompt := postMCP(t, url,
		`{"jsonrpc":"2.0","id":5,"method":"prompts/get","params":{"name":"planning","arguments":{}}}`,
		legacyHeaders(session))
	require.Nil(t, prompt.Error)
	var p promptResult
	require.NoError(t, json.Unmarshal(prompt.Result, &p))
	require.Len(t, p.Messages, 1)
	modern, rpcErr := getPrompt(t, url, legacyClient, "planning", `{}`)
	require.Nil(t, rpcErr)
	assert.Equal(t, modern, p.Messages[0].Content.Text, "the prompt renders as it does for 2026-07-28, for the harness clientInfo names")
	assert.Equal(t, renderedFor(t, "planning", "claude-code"), p.Messages[0].Content.Text)
}

// A 2025-11-25 session gets no event stream (GET is 405, as the spec allows
// a server that sends nothing unprompted), and DELETE ends it. Clients send that
// DELETE with no body and no Content-Type, so guardWrites lets it through the
// content-type check but still refuses one a browser sent from another site.
func TestServeEndsMCPSessions(t *testing.T) {
	url := serveMCP(t)
	session, _ := initializeLegacy(t, url, "pi", "0.99.1")
	send := func(method string, extra map[string]string) int {
		req, err := http.NewRequest(method, url, nil)
		require.NoError(t, err)
		req.Header.Set("Accept", "application/json, text/event-stream")
		for k, v := range legacyHeaders(session) {
			req.Header.Set(k, v)
		}
		for k, v := range extra {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	listStatus := func() int {
		resp, _ := sendMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`, legacyHeaders(session))
		return resp.StatusCode
	}

	assert.Equal(t, http.StatusMethodNotAllowed, send(http.MethodGet, nil))
	assert.Equal(t, http.StatusForbidden,
		send(http.MethodDelete, map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}),
		"a cross-origin DELETE is refused")
	assert.Equal(t, http.StatusOK, listStatus(), "a refused DELETE leaves the session open")

	assert.Equal(t, http.StatusNoContent, send(http.MethodDelete, nil), "a body-less DELETE with no Content-Type ends the session")
	assert.Equal(t, http.StatusNotFound, listStatus(), "an ended session is unknown")
}

// A session belongs to the project it was opened at: another project's URL
// doesn't know it.
func TestServeKeepsMCPSessionsPerProject(t *testing.T) {
	url := serveMCPWithConfig(t, `{"owner":"md","projects":{"things":["git:github.com/acme/things"],"other":["git:github.com/acme/other"]}}`)
	session, _ := initializeLegacy(t, url, "pi", "0.99.1")

	resp, _ := sendMCP(t, strings.Replace(url, "/md/things/", "/md/other/", 1),
		`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`, legacyHeaders(session))
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)

	resp, _ = sendMCP(t, url, `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`, legacyHeaders(session))
	assert.Equal(t, http.StatusOK, resp.StatusCode)
}

// A page on another site can't write through MCP: a browser request whose
// Sec-Fetch-Site or Origin names another site is refused before any tool runs,
// and so is a form post, while an MCP client, which sends neither header,
// writes.
func TestServeRefusesCrossOriginMCPWrite(t *testing.T) {
	url := serveMCP(t)
	newCall := func(title string) string {
		return `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"new","arguments":{"title":"` + title + `"},` + mcpMeta + `}}`
	}

	for name, browser := range map[string]map[string]string{
		"fetch":                    {"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"},
		"old browser, Origin only": {"Origin": "https://evil.example"},
		"form post":                {"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site", "Content-Type": "text/plain"},
	} {
		h := modernHeaders("tools/call", "new")
		maps.Copy(h, browser)
		resp, body := sendMCP(t, url, newCall("cross-origin "+name), h)
		assert.Equal(t, http.StatusForbidden, resp.StatusCode, name)
		assert.Contains(t, string(body), `"code":"cross_origin"`, name)
	}
	assert.NotContains(t, listTitles(t, url), "cross-origin", "a refused write leaves the store unchanged")

	_, call := postMCP(t, url, newCall("from an MCP client"), modernHeaders("tools/call", "new"))
	require.Nil(t, call.Error)
	assert.NotContains(t, string(call.Result), `"isError":true`)
	assert.Contains(t, listTitles(t, url), "from an MCP client")
}

// listTitles returns the project's things as the list tool prints them.
func listTitles(t *testing.T, url string) string {
	t.Helper()
	_, list := postMCP(t, url,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list","arguments":{},`+mcpMeta+`}}`,
		modernHeaders("tools/call", "list"))
	require.Nil(t, list.Error)
	return string(list.Result)
}
