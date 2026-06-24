package web

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/view"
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

// linkChildOf makes child a child_of parent — the edge view.Forest nests on.
func linkChildOf(t *testing.T, database *db.DB, childID, parentID string) {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	_, err = db.CreateEdge(conn, childID, parentID, db.CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
}

// createScoped makes a root thing in the given project scope — the multi-value
// scope facet the forest filter and /api/meta scope list read.
func createScoped(t *testing.T, database *db.DB, title, scope string) db.Thing {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{
		Title:      title,
		Properties: map[string]json.RawMessage{"scope": json.RawMessage(`["` + scope + `"]`)},
	})
	require.NoError(t, err)
	return thing
}

// getForest drives the forest endpoint with an optional scope and returns the
// decoded roots.
func getForest(t *testing.T, srv *Server, query string) []*view.ForestNode {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/forest"+query, nil))
	require.Equal(t, http.StatusOK, rec.Code)
	var forest []*view.ForestNode
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &forest))
	return forest
}

// postStatus drives the status-write endpoint and returns the recorder.
func postStatus(t *testing.T, srv *Server, id string, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/things/"+id+"/status", strings.NewReader(body))
	srv.handler().ServeHTTP(rec, req)
	return rec
}

// planned creates a thing already advanced to "planned" (with the outcome the
// gate requires), so a status write has a non-observed `from` to guard on.
func planned(t *testing.T, database *db.DB, title string) db.Thing {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: title, Status: "planned", Outcome: "land it"})
	require.NoError(t, err)
	return thing
}

func TestStatusWriteFlipsOnMatchingFrom(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "advance me")

	rec := postStatus(t, srv, thing.ID, `{"status":"active","from":"planned"}`)

	require.Equal(t, http.StatusOK, rec.Code)
	var got db.Thing
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, db.Status("active"), got.Status, "a matching from flips the status")
}

func TestStatusWriteAcceptsMessageOnLiveTransition(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "note the move")

	// A message rides every write, not just terminal ones; a non-terminal target
	// carrying one must still succeed (the message lands on the change row).
	rec := postStatus(t, srv, thing.ID, `{"status":"active","from":"planned","message":"picking this up"}`)

	require.Equal(t, http.StatusOK, rec.Code)
	var got db.Thing
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, db.Status("active"), got.Status, "a live transition with a message succeeds")
}

func TestStatusWriteStaleFromIs409(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "moved underneath")

	// The row holds "planned"; the client thinks it's still "observed".
	rec := postStatus(t, srv, thing.ID, `{"status":"active","from":"observed"}`)

	require.Equal(t, http.StatusConflict, rec.Code)
	var body struct {
		Code   string `json:"code"`
		Detail struct {
			Current string `json:"current"`
		} `json:"detail"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "conflict", body.Code)
	assert.Equal(t, "planned", body.Detail.Current, "409 carries the live status")

	// No write happened: the row still holds its original status.
	getRec := httptest.NewRecorder()
	srv.handler().ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "/api/things/"+thing.ID, nil))
	var after db.Thing
	require.NoError(t, json.Unmarshal(getRec.Body.Bytes(), &after))
	assert.Equal(t, db.Status("planned"), after.Status, "a 409 leaves the row unchanged")
}

func TestStatusWriteTerminalNeedsMessage(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "finish me")

	// done is terminal; without a message the db gate rejects it as a 400 — the
	// same outcome `things update` produces for a missing terminal message.
	rec := postStatus(t, srv, thing.ID, `{"status":"done","from":"planned"}`)
	require.Equal(t, http.StatusBadRequest, rec.Code)
	var body struct {
		Code string `json:"code"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "validation", body.Code)

	// With a message the same terminal transition succeeds.
	ok := postStatus(t, srv, thing.ID, `{"status":"done","from":"planned","message":"landed"}`)
	require.Equal(t, http.StatusOK, ok.Code)
	var got db.Thing
	require.NoError(t, json.Unmarshal(ok.Body.Bytes(), &got))
	assert.Equal(t, db.Status("done"), got.Status)
}

// errorCode posts a status write and asserts it failed with the given HTTP
// status and structured error code — the rejection paths that don't reach the
// db mutation.
func errorCode(t *testing.T, srv *Server, id, body string, wantStatus int, wantCode string) {
	t.Helper()
	rec := postStatus(t, srv, id, body)
	require.Equal(t, wantStatus, rec.Code)
	var got struct {
		Code string `json:"code"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, wantCode, got.Code)
}

func TestStatusWriteMissingIDIs404(t *testing.T) {
	srv, _ := newTestServer(t)
	errorCode(t, srv, "nope", `{"status":"active","from":"observed"}`, http.StatusNotFound, "not_found")
}

// from is mandatory: it's the status the compare-and-swap guards on. An omitted
// from is a missing-field 400, not a stale-view 409 against an empty guard.
func TestStatusWriteMissingFromIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "no from")
	errorCode(t, srv, thing.ID, `{"status":"active"}`, http.StatusBadRequest, "validation")
}

func TestStatusWriteMissingStatusIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "no status")
	errorCode(t, srv, thing.ID, `{"from":"planned"}`, http.StatusBadRequest, "validation")
}

// DisallowUnknownFields rejects junk payloads as invalid_json (400), the same as
// malformed JSON — distinct from the validation path the missing-field cases hit.
func TestStatusWriteUnknownFieldIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "junk field")
	errorCode(t, srv, thing.ID, `{"status":"active","from":"planned","bogus":1}`, http.StatusBadRequest, "invalid_json")
}

func TestStatusWriteMalformedJSONIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "malformed")
	errorCode(t, srv, thing.ID, `{not json`, http.StatusBadRequest, "invalid_json")
}

// An invalid status value flows through to the db's validateStatus, which the
// handler surfaces as a 400 validation error — the same outcome as the CLI.
func TestStatusWriteInvalidStatusIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "bad target")
	errorCode(t, srv, thing.ID, `{"status":"frobbed","from":"planned"}`, http.StatusBadRequest, "validation")
}

func TestStatusWriteOversizeBodyIs413(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planned(t, database, "too big")
	// A valid-JSON body past the 64 KiB cap: oversized, not malformed, so 413.
	big := `{"status":"active","from":"planned","message":"` + strings.Repeat("x", 70<<10) + `"}`
	errorCode(t, srv, thing.ID, big, http.StatusRequestEntityTooLarge, "too_large")
}

func TestMetaServesStatusVocabularyFromEnums(t *testing.T) {
	srv, _ := newTestServer(t)

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/meta", nil))

	require.Equal(t, http.StatusOK, rec.Code)
	var body struct {
		Statuses []string `json:"statuses"`
		Terminal []string `json:"terminal"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	// The control's options and terminal set come straight from the db enums — not
	// a curated subset — so the UI can never drift from the validators.
	assert.Equal(t, db.ValidStatuses(), body.Statuses)
	assert.Equal(t, db.TerminalStatuses(), body.Terminal)
}

func TestMetaServesScopeValues(t *testing.T) {
	srv, database := newTestServer(t)
	// Insert out of order so the assert genuinely pins the SQL's ORDER BY, not the
	// insertion order.
	createScoped(t, database, "beta thing", "proj/beta")
	createScoped(t, database, "alpha thing", "proj/alpha")

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/meta", nil))
	require.Equal(t, http.StatusOK, rec.Code)
	var body struct {
		Scopes []string `json:"scopes"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	// The scope selector is populated from this list — the distinct project values
	// across live things, sorted.
	assert.Equal(t, []string{"proj/alpha", "proj/beta"}, body.Scopes)
}

func TestForestScopeFilter(t *testing.T) {
	srv, database := newTestServer(t)
	createScoped(t, database, "alpha thing", "proj/alpha")
	createScoped(t, database, "beta thing", "proj/beta")

	// scope= narrows to one project; the other project's root is absent.
	scoped := getForest(t, srv, "?scope=proj/alpha")
	require.Len(t, scoped, 1)
	assert.Equal(t, "alpha thing", scoped[0].Thing.Title)

	// Omitting scope (and the explicit "all") returns every project.
	assert.Len(t, getForest(t, srv, ""), 2)
	assert.Len(t, getForest(t, srv, "?scope=all"), 2)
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

	var forest []*view.ForestNode
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &forest))
	// The child is nested under its parent, not a second root — so the API
	// renders the same child_of hierarchy `things tree` shows.
	require.Len(t, forest, 1)
	assert.Equal(t, parent.ID, forest[0].Thing.ID)
	require.Len(t, forest[0].Children, 1)
	assert.Equal(t, child.ID, forest[0].Children[0].Thing.ID)
}

// TestForestActiveCarriesClaimant pins the wire data the web "what's in flight,
// by whom" view reads: an active thing's row carries its claimant identity
// (actor@host · session) in updated_identity. The client renders the badge from
// it (forest.ts claimant). Sorting active to the top is the client's job
// (forest.ts actionabilityRank), not the forest endpoint's, so it isn't asserted
// here.
func TestForestActiveCarriesClaimant(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "picker")
	t.Setenv("THINGS_HOST", "rig")
	t.Setenv("THINGS_SESSION", "")
	t.Setenv("CLAUDE_CODE_SESSION_ID", "")

	srv, database := newTestServer(t)
	idle := createThing(t, database, "idle work")
	active := createThing(t, database, "active work")
	func() {
		conn, err := database.Conn(context.Background())
		require.NoError(t, err)
		defer database.Put(conn)
		outcome := "ship it"
		status := db.StatusActive
		_, err = db.UpdateThing(conn, active.ID, db.UpdateParams{Outcome: &outcome, Status: &status})
		require.NoError(t, err)
	}()

	forest := getForest(t, srv, "")
	byID := map[string]*view.ForestNode{}
	for _, n := range forest {
		byID[n.Thing.ID] = n
	}

	require.Contains(t, byID, active.ID)
	assert.Equal(t, db.Status("active"), byID[active.ID].Thing.Status)
	// The claimant rides on the wire as the composite identity the client shows on
	// the active row; the idle row's update carried the same actor but the client
	// surfaces identity only for active rows.
	assert.Equal(t, "picker@rig", byID[active.ID].Thing.UpdatedIdentity)
	assert.Contains(t, byID, idle.ID)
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

// TestThingByIDComposedDetail asserts the detail endpoint returns the composed
// view.Compose output — own comments and inherited ancestor context — not just
// the bare row.
func TestThingByIDComposedDetail(t *testing.T) {
	srv, database := newTestServer(t)

	// Seed in a closure so the conn returns to the pool via defer even if a setup
	// assertion fails (require calls runtime.Goexit, which still runs defers).
	child := func() db.Thing {
		conn, err := database.Conn(context.Background())
		require.NoError(t, err)
		defer database.Put(conn)
		parent, err := db.CreateThing(conn, db.CreateParams{Title: "the plan", Body: "plan context inherited down"})
		require.NoError(t, err)
		child, err := db.CreateThing(conn, db.CreateParams{Title: "the leaf"})
		require.NoError(t, err)
		_, err = db.CreateEdge(conn, child.ID, parent.ID, db.CreateEdgeParams{Type: "child_of"})
		require.NoError(t, err)
		_, err = db.CreateComment(conn, db.CreateCommentParams{Body: "a note on the leaf"}, []string{child.ID})
		require.NoError(t, err)
		return child
	}()

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/things/"+child.ID, nil))
	require.Equal(t, http.StatusOK, rec.Code)

	var got struct {
		ID       string `json:"id"`
		Comments []struct {
			Body string `json:"body"`
		} `json:"comments"`
		InheritedContext []struct {
			Body string `json:"body"`
		} `json:"inherited_context"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, child.ID, got.ID)
	require.Len(t, got.Comments, 1, "own comments are included")
	assert.Equal(t, "a note on the leaf", got.Comments[0].Body)
	require.Len(t, got.InheritedContext, 1, "ancestor context is inherited down")
	assert.Equal(t, "plan context inherited down", got.InheritedContext[0].Body)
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

	// The bind must stay loopback-only — a regression to 0.0.0.0 would expose
	// the dashboard on every interface.
	assert.True(t, strings.HasPrefix(srv.addr(), "127.0.0.1:"),
		"server must bind loopback only, got %q", srv.addr())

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
	// The embedded shell is the built SPA's index.html: the #root mount the app
	// renders into, plus a module script. Asserting the structure (not a copy
	// string) keeps the test stable across rebuilds, whose asset hashes change.
	body := rec.Body.String()
	assert.Contains(t, body, `<div id="root">`)
	assert.Contains(t, body, "<script")
}
