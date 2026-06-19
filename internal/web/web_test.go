package web

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

func newTestServer(t *testing.T) (*Server, *db.DB) {
	t.Helper()
	database, err := db.Open(filepath.Join(t.TempDir(), "web.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = database.Close() })
	return New(database), database
}

func createThing(t *testing.T, database *db.DB, title string) db.Thing {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: title})
	require.NoError(t, err)
	return thing
}

// linkChildOf makes child a child_of parent — the edge LoadForest nests on.
func linkChildOf(t *testing.T, database *db.DB, childID, parentID string) {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	_, err = db.CreateEdge(conn, childID, parentID, db.CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
}

func TestForestNestsChildrenUnderRoots(t *testing.T) {
	srv, database := newTestServer(t)
	parent := createThing(t, database, "the parent")
	child := createThing(t, database, "the child")
	linkChildOf(t, database, child.ID, parent.ID)

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/forest", nil))

	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "application/json", rec.Header().Get("Content-Type"))

	var forest []*db.TreeNode
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &forest))
	// The child is nested under its parent, not a second root — so the API
	// renders the same child_of hierarchy `things tree` shows.
	require.Len(t, forest, 1)
	assert.Equal(t, parent.ID, forest[0].Thing.ID)
	require.Len(t, forest[0].Children, 1)
	assert.Equal(t, child.ID, forest[0].Children[0].Thing.ID)
}

func TestThingByIDFound(t *testing.T) {
	srv, database := newTestServer(t)
	created := createThing(t, database, "find me")

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/things/"+created.ID, nil))

	require.Equal(t, http.StatusOK, rec.Code)
	var thing db.Thing
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &thing))
	assert.Equal(t, created.ID, thing.ID)
}

func TestThingByIDMissingIs404(t *testing.T) {
	srv, _ := newTestServer(t)

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/things/nope", nil))

	require.Equal(t, http.StatusNotFound, rec.Code)
	// The error body carries the same {error, code, detail} contract as the CLI.
	var body struct {
		Error string `json:"error"`
		Code  string `json:"code"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "not_found", body.Code)
	assert.NotEmpty(t, body.Error)
}

func TestVersionChangesAfterWrite(t *testing.T) {
	srv, database := newTestServer(t)

	before := getVersion(t, srv)
	// Stable across repeated reads when nothing wrote — the watermark tracks
	// commits, not reads.
	assert.Equal(t, before, getVersion(t, srv), "data_version should not move on a bare read")

	createThing(t, database, "bumps the watermark")
	after := getVersion(t, srv)

	assert.NotEqual(t, before, after, "data_version should advance after a write")
}

// TestVersionSurvivesRequestContextCancel guards the pinned-connection trap:
// DataVersion holds one connection whose interrupt binds to the context of the
// acquiring call. If handleVersion passed the per-request context, the first
// request's completion would interrupt every later watermark read. A live Run
// (real per-request contexts that get canceled) makes the regression visible —
// the httptest recorder path uses a non-cancelable Background request context.
func TestVersionSurvivesRequestContextCancel(t *testing.T) {
	srv, _ := newTestServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan error, 1)
	go func() { done <- srv.Run(ctx) }()
	require.Eventually(t, func() bool { return srv.addr() != "" }, time.Second, 5*time.Millisecond)

	for range 3 {
		resp, err := http.Get("http://" + srv.addr() + "/api/version")
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, resp.StatusCode, "watermark read must not be interrupted by a prior request ending")
		_ = resp.Body.Close()
	}

	cancel()
	<-done
}

func getVersion(t *testing.T, srv *Server) int64 {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/version", nil))
	require.Equal(t, http.StatusOK, rec.Code)
	var body struct {
		DataVersion int64 `json:"data_version"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	return body.DataVersion
}

func TestRunServesThenStopsOnContextCancel(t *testing.T) {
	srv, _ := newTestServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan error, 1)
	go func() { done <- srv.Run(ctx) }()

	// Run binds on a random port, so wait for the address to be recorded.
	require.Eventually(t, func() bool {
		return srv.addr() != ""
	}, time.Second, 5*time.Millisecond)

	resp, err := http.Get("http://" + srv.addr() + "/api/version")
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	_ = resp.Body.Close()

	cancel()
	select {
	case err := <-done:
		assert.NoError(t, err, "context cancel is a clean shutdown")
	case <-time.After(6 * time.Second):
		t.Fatal("Run did not return after context cancel")
	}
}

func TestServesEmbeddedSPA(t *testing.T) {
	srv, _ := newTestServer(t)

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))

	require.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), "things web")
}
