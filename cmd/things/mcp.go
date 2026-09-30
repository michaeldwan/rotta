package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/devhelpers"
	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/michaeldwan/things/internal/web"
)

// The MCP revisions served. 2026-07-28 has no initialize handshake and no
// session: every request carries its version, client identity and
// capabilities in _meta. 2025-11-25 is served beside it for clients that don't
// speak 2026-07-28 yet: it starts with initialize, which is the only request
// that carries clientInfo, so the server keeps it in a session.
const (
	mcpProtocolVersion       = "2026-07-28"
	mcpLegacyProtocolVersion = "2025-11-25"
)

// mcpProtocolVersions lists the served revisions, newest first, as errors and
// server/discover name them.
var mcpProtocolVersions = []string{mcpProtocolVersion, mcpLegacyProtocolVersion}

// JSON-RPC error codes. The first two are the ones the MCP 2026-07-28 spec
// defines for Streamable HTTP; an initialize naming a version this server
// doesn't serve gets the invalid-params error the 2025-11-25 spec shows for
// it.
const (
	codeHeaderMismatch             = -32020
	codeUnsupportedProtocolVersion = -32022
	codeInvalidRequest             = -32600
	codeInvalidParams              = -32602
)

// mcpSessionTimeout is how long a 2025-11-25 session may sit idle before the
// server drops it. A client whose session is gone gets 404 and has to
// initialize again, so it is long: a session holds only its initialize params
// and the server built for it, and nothing else depends on it (claims are held
// by token).
const mcpSessionTimeout = 24 * time.Hour

// newMCPHandler serves the agent command set over MCP at /{owner}/{project}/mcp.
// The web server resolves the project and puts it in the request's context
// (web.ProjectFromContext) before this handler runs.
//
// go-sdk serves 2026-07-28 statelessly: server/discover, tools/list and
// tools/call, validating the MCP-Protocol-Version, Mcp-Method and Mcp-Name
// headers against the body and the required _meta on every request. A server
// is built per request, so everything a request needs (its project, and
// through the tool calls its clientInfo) is in hand without shared state.
//
// 2025-11-25 is served by a second, stateful go-sdk handler per project: an
// initialize builds a server for the project and opens a session keyed by the
// Mcp-Session-Id it returns, and the requests that follow reach that session,
// where go-sdk reads clientInfo from the initialize params. mcpProtocols
// routes each request to one of the two and refuses anything else. configPath
// is the store's config.json, which prime renders its configured values from.
func newMCPHandler(database *db.DB, configPath string) http.Handler {
	newServer := func(r *http.Request) *mcp.Server {
		p, ok := web.ProjectFromContext(r.Context())
		if !ok {
			return nil // answered 400 by go-sdk; the web server always sets it
		}
		return newMCPServer(database, configPath, p)
	}
	return &mcpProtocols{
		stateless: mcp.NewStreamableHTTPHandler(newServer, &mcp.StreamableHTTPOptions{
			Stateless:                    true,
			JSONResponse:                 true,
			PropagateRequestCancellation: true,
		}),
		newSessions: func() http.Handler {
			return mcp.NewStreamableHTTPHandler(newServer, &mcp.StreamableHTTPOptions{
				JSONResponse:   true,
				SessionTimeout: mcpSessionTimeout,
			})
		},
		sessions: map[string]http.Handler{},
	}
}

// newMCPServer builds the MCP server for one request to project p: one tool
// per agent-facing command, the prime tool, the procedure prompts, and
// instructions for the requesting client.
func newMCPServer(database *db.DB, configPath string, p web.Project) *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: "things", Version: serverVersion()}, &mcp.ServerOptions{
		SupportedProtocolVersions: mcpProtocolVersions,
		Capabilities: &mcp.ServerCapabilities{
			Tools:   &mcp.ToolCapabilities{},
			Prompts: &mcp.PromptCapabilities{},
		},
	})
	s.AddReceivingMiddleware(addMCPInstructions(p))
	addPrimeTool(s, configPath)
	addMCPPrompts(s, configPath)
	for _, t := range mcpTools() {
		s.AddTool(t.tool(), func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return callTool(ctx, database, p, req.ClientInfo(), t, req.Params.Arguments), nil
		})
	}
	return s
}

// callTool runs one tool call as its command would run from the CLI, with the
// project and identity of the request instead of the process, and returns what
// the command printed as the tool's result object (mcpTool.result). A command
// failure is a tool result with isError set and no structuredContent, carrying
// the same JSON the CLI prints as text, so the model can read and act on it.
func callTool(ctx context.Context, database *db.DB, p web.Project, client *mcp.Implementation, t mcpTool, args json.RawMessage) *mcp.CallToolResult {
	if len(args) == 0 {
		args = json.RawMessage(`{}`)
	}
	if err := refuseScopes(t.name, args, p); err != nil {
		return toolError(nil, err)
	}
	if err := t.validate(args); err != nil {
		return toolError(nil, err)
	}
	conn, err := database.Conn(ctx)
	if err != nil {
		return toolError(nil, err)
	}
	defer database.Put(conn)

	var out bytes.Buffer
	cl := mcpCaller(conn, p, client)
	cl.out = &out
	err = db.WithIdentity(conn, db.Identity{Actor: mcpActor(client)}, func() error {
		return t.run(cl, args)
	})
	if err != nil {
		return toolError(out.Bytes(), err)
	}
	res, err := t.result(out.Bytes())
	if err != nil {
		return toolError(nil, err)
	}
	return res
}

// toolError is a failed call's result. Per-line error envelopes the command
// already wrote (errSilentExit) are the whole report; any other error is
// rendered as the CLI renders it on stderr.
func toolError(out []byte, err error) *mcp.CallToolResult {
	text := string(out)
	if !errors.Is(err, errSilentExit) {
		se := thingserr.AsStructured(err)
		b, encErr := jsonutil.Marshal(errorResponse{Error: err.Error(), Code: se.ErrorCode(), Detail: se.ErrorDetail()})
		if encErr != nil {
			b = []byte(err.Error())
		}
		text += string(b) + "\n"
	}
	return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: text}}}
}

// mcpCaller is the caller for one tool call to project p. The project's scopes
// are what queries default to and what a new thing is stamped with, as the
// CLI's resolved project is. The client's clientInfo is who its writes are
// recorded as, with no session (the protocol has none), and who its claims are
// held by, through a claim token. The server's own cwd and git repo describe
// the server, not the client, so nothing is detected from them.
func mcpCaller(conn *sqlite.Conn, p web.Project, client *mcp.Implementation) *caller {
	prov := map[string]json.RawMessage{}
	if client != nil && client.Name != "" {
		b, _ := jsonutil.Marshal(client.Name) // string marshal never fails
		prov["agent"] = b
	}
	return &caller{
		conn:  conn,
		out:   io.Discard,
		notes: io.Discard,
		scope: func() ([]string, error) {
			if len(p.Scopes) == 0 {
				// A nil scope means "every project" to a query; never let an
				// empty project widen into that.
				return nil, fmt.Errorf("project %s/%s has no scopes", p.Owner, p.Name)
			}
			return slices.Clone(p.Scopes), nil
		},
		prov:           func() map[string]json.RawMessage { return prov },
		outsideProject: fmt.Sprintf("this MCP connection works only in project %s/%s", p.Owner, p.Name),
		claimsByToken:  true,
		claimedBy:      mcpActor(client),
	}
}

// mcpActor is the actor an MCP client's writes record: its clientInfo name and
// version as name/version. clientInfo is optional in the protocol; without it
// the actor is "unknown", as the CLI's is with no signal in its environment.
func mcpActor(client *mcp.Implementation) string {
	switch {
	case client == nil || client.Name == "":
		return "unknown"
	case client.Version == "":
		return client.Name
	default:
		return client.Name + "/" + client.Version
	}
}

func serverVersion() string {
	if devhelpers.Version != "" {
		return devhelpers.Version
	}
	if m := readVersionMetadata(); m.revision != "" {
		return shortRevision(m.revision)
	}
	return "dev"
}

// mcpProtocols sends each MCP request to the handler for its protocol and
// answers the ones neither serves with a JSON-RPC error naming both versions.
//
// A 2026-07-28 request names its version in the MCP-Protocol-Version header
// and goes to the stateless handler. A 2025-11-25 client starts with an
// initialize naming its version in the body, and sends every request after it
// with the Mcp-Session-Id the initialize returned; those go to the project's
// session handler. Sessions are per project, so a session opened at one
// project's URL is unknown (404) at another's and can't act on the wrong
// project. Refused: an initialize for any other version, a request without
// the version header and without a session, a 2025-11-25 request without a
// session, and a request naming any other version.
type mcpProtocols struct {
	stateless   http.Handler
	newSessions func() http.Handler

	mu       sync.Mutex
	sessions map[string]http.Handler // by owner/project
}

// sessionsFor returns p's 2025-11-25 session handler, making it on first use.
// A session keeps the project it was opened with until it ends, so a changed
// config.json reaches a session opened after the change.
func (m *mcpProtocols) sessionsFor(p web.Project) http.Handler {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := p.Owner + "/" + p.Name
	h, ok := m.sessions[key]
	if !ok {
		h = m.newSessions()
		m.sessions[key] = h
	}
	return h
}

func (m *mcpProtocols) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	session := r.Header.Get("Mcp-Session-Id")
	legacy := func() {
		p, ok := web.ProjectFromContext(r.Context())
		if !ok {
			http.Error(w, "no project", http.StatusBadRequest) // the web server always sets it
			return
		}
		m.sessionsFor(p).ServeHTTP(w, r)
	}
	if r.Method != http.MethodPost {
		// DELETE ends a 2025-11-25 session. Anything else, including the GET
		// a 2025-11-25 client may send for an event stream, gets 405 from the
		// stateless handler: the server sends nothing unprompted, and the
		// spec lets a server without a stream answer 405. An open stream would
		// also hold `things serve` up when it shuts down.
		if r.Method == http.MethodDelete && session != "" {
			legacy()
		} else {
			m.stateless.ServeHTTP(w, r)
		}
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, mcp.DefaultMaxRequestBodyBytes))
	if err != nil {
		http.Error(w, "reading request body: "+err.Error(), http.StatusRequestEntityTooLarge)
		return
	}
	r.Body = io.NopCloser(bytes.NewReader(body))

	var msg struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			ProtocolVersion string `json:"protocolVersion"`
		} `json:"params"`
	}
	_ = json.Unmarshal(body, &msg) // an unparseable body is go-sdk's to reject

	version := r.Header.Get("MCP-Protocol-Version")
	switch {
	case msg.Method == "initialize":
		switch requested := msg.Params.ProtocolVersion; requested {
		case mcpLegacyProtocolVersion:
			legacy()
		case mcpProtocolVersion:
			writeRPCError(w, msg.ID, codeInvalidParams,
				fmt.Sprintf("MCP %s has no initialize handshake: start with server/discover", mcpProtocolVersion),
				unsupportedVersionData(requested))
		default:
			writeRPCError(w, msg.ID, codeInvalidParams, unsupportedVersionMessage(requested),
				unsupportedVersionData(requested))
		}
	case version == mcpProtocolVersion:
		m.stateless.ServeHTTP(w, r)
	case version == "" && session == "":
		writeRPCError(w, msg.ID, codeHeaderMismatch,
			fmt.Sprintf("missing required MCP-Protocol-Version header: this server speaks MCP %s", strings.Join(mcpProtocolVersions, " and ")), nil)
	case version == "" || version == mcpLegacyProtocolVersion:
		if session == "" {
			writeRPCError(w, msg.ID, codeInvalidRequest,
				fmt.Sprintf("missing Mcp-Session-Id header: an MCP %s client starts with initialize and sends the session id it returns on every request after it", mcpLegacyProtocolVersion), nil)
			return
		}
		legacy()
	default:
		writeRPCError(w, msg.ID, codeUnsupportedProtocolVersion, unsupportedVersionMessage(version),
			unsupportedVersionData(version))
	}
}

func unsupportedVersionMessage(requested string) string {
	return fmt.Sprintf("unsupported protocol version %q: this server speaks MCP %s", requested, strings.Join(mcpProtocolVersions, " and "))
}

func unsupportedVersionData(requested string) map[string]any {
	return map[string]any{"supported": mcpProtocolVersions, "requested": requested}
}

// writeRPCError writes a 400 with a JSON-RPC error response, the status the
// spec gives both header and version failures.
func writeRPCError(w http.ResponseWriter, id json.RawMessage, code int, message string, data any) {
	type rpcError struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    any    `json:"data,omitempty"`
	}
	resp := struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id,omitempty"`
		Error   rpcError        `json:"error"`
	}{JSONRPC: "2.0", ID: id, Error: rpcError{Code: code, Message: message, Data: data}}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusBadRequest)
	_ = jsonutil.NewEncoder(w).Encode(resp)
}
