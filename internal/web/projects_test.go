package web

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func testProjects() Projects {
	return Projects{Owner: "md", Scopes: map[string][]string{
		"things": {"git:github.com/michaeldwan/things", "project:agent-tasks"},
		"blog":  {"project:blog"},
	}}
}

func TestProjectsResolve(t *testing.T) {
	p, err := testProjects().Resolve("md", "things")
	require.NoError(t, err)
	assert.Equal(t, Project{
		Owner:  "md",
		Name:   "things",
		Scopes: []string{"git:github.com/michaeldwan/things", "project:agent-tasks"},
	}, p)

	for _, tt := range []struct{ owner, name string }{
		{"md", "nope"},
		{"someone", "things"},
	} {
		_, err := testProjects().Resolve(tt.owner, tt.name)
		var unknown *UnknownProjectError
		require.ErrorAs(t, err, &unknown, "%s/%s", tt.owner, tt.name)
		assert.Equal(t, []string{"md/blog", "md/things"}, unknown.Configured)
		assert.Contains(t, err.Error(), "configured: md/blog, md/things")
	}

	_, err = Projects{Owner: "md"}.Resolve("md", "things")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "no projects are configured")
}

func serveMCPPath(srv *Server, method, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	srv.handler().ServeHTTP(rec, req)
	return rec
}

// TestProjectMCPRouteHandsResolvedProjectToHandler pins the seam the MCP handler
// mounts on: every method on /{owner}/{project}/mcp reaches it, with the
// resolved project (its whole scope set) in the request context.
func TestProjectMCPRouteHandsResolvedProjectToHandler(t *testing.T) {
	srv, _ := newTestServer(t)
	srv.projects = testProjects()
	var got []Project
	srv.mcp = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := ProjectFromContext(r.Context())
		require.True(t, ok)
		got = append(got, p)
		w.WriteHeader(http.StatusAccepted)
	})

	for _, method := range []string{http.MethodPost, http.MethodGet} {
		rec := serveMCPPath(srv, method, "/md/things/mcp")
		assert.Equal(t, http.StatusAccepted, rec.Code, method)
	}
	require.Len(t, got, 2)
	assert.Equal(t, []string{"git:github.com/michaeldwan/things", "project:agent-tasks"}, got[0].Scopes)
}

func TestProjectMCPRouteRefusesUnknownProject(t *testing.T) {
	srv, _ := newTestServer(t)
	srv.projects = testProjects()
	srv.mcp = http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("an unknown project must not reach the MCP handler")
	})

	for _, path := range []string{"/md/nope/mcp", "/someone/things/mcp"} {
		rec := serveMCPPath(srv, http.MethodPost, path)
		require.Equal(t, http.StatusNotFound, rec.Code, path)
		var body struct {
			Error  string         `json:"error"`
			Code   string         `json:"code"`
			Detail map[string]any `json:"detail"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
		assert.Equal(t, "not_found", body.Code)
		assert.Contains(t, body.Error, "configured: md/blog, md/things")
		assert.Equal(t, []any{"md/blog", "md/things"}, body.Detail["configured"])
	}
}

func TestProjectMCPRouteWithoutHandlerIs501(t *testing.T) {
	srv, _ := newTestServer(t)
	srv.projects = testProjects()

	rec := serveMCPPath(srv, http.MethodPost, "/md/blog/mcp")
	require.Equal(t, http.StatusNotImplemented, rec.Code)
	assert.Contains(t, rec.Body.String(), "project:blog")
}

// TestProjectMCPRouteLeavesAPIAndSPAAlone pins what the new route must not
// capture: /api/things/mcp is a thing lookup, and the SPA's deep links (all
// starting with two segments) still cold-load the shell, including a scope id
// ending in /mcp, which the SPA encodes as one segment.
func TestProjectMCPRouteLeavesAPIAndSPAAlone(t *testing.T) {
	srv, _ := newTestServer(t)
	srv.projects = Projects{Owner: "scope", Scopes: map[string][]string{"x": {"project:x"}}}
	srv.mcp = http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("only /{owner}/{project}/mcp reaches the MCP handler")
	})

	rec := serveMCPPath(srv, http.MethodGet, "/api/things/mcp")
	require.Equal(t, http.StatusNotFound, rec.Code)
	assert.Contains(t, rec.Body.String(), `"code":"not_found"`)
	assert.NotContains(t, rec.Body.String(), "configured", "/api/things/mcp is a thing lookup, not a project")

	for _, path := range []string{
		"/scope/project:alpha",
		"/scope/project:alpha/thing/abc123",
		"/thing/abc123",
		"/scope/project%3Ax%2Fmcp",
	} {
		rec := serveMCPPath(srv, http.MethodGet, path)
		require.Equal(t, http.StatusOK, rec.Code, path)
		assert.Contains(t, rec.Body.String(), `<div id="root">`, "%s serves the SPA shell", path)
	}
}
