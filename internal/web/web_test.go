package web

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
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

// planFixture makes a goalless plan — legal, and the container a task needs.
func planFixture(t *testing.T, database *db.DB, title string) db.Thing {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: title, Type: db.TypePlan})
	require.NoError(t, err)
	return thing
}

// taskFixture creates a task and parents it in one transaction — the only legal
// way to author one, since a root task violates the second type invariant.
func taskFixture(t *testing.T, database *db.DB, title, parentID string) db.Thing {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	var task db.Thing
	require.NoError(t, db.WithTx(conn, func() error {
		var err error
		task, err = db.CreateThing(conn, db.CreateParams{Title: title, Type: db.TypeTask})
		if err != nil {
			return err
		}
		_, err = db.CreateEdge(conn, task.ID, parentID, db.CreateEdgeParams{Type: "child_of"})
		return err
	}))
	return task
}

func idsOf(things []db.Thing) []string {
	ids := make([]string, 0, len(things))
	for _, thing := range things {
		ids = append(ids, thing.ID)
	}
	return ids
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

// createScoped makes a root thing carrying the given typed scope id — the
// multi-value scopes column the forest filter and /api/meta scope list read.
func createScoped(t *testing.T, database *db.DB, title, scope string) db.Thing {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{
		Title:  title,
		Scopes: []string{scope},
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
	req.Header.Set("Content-Type", "application/json")
	srv.handler().ServeHTTP(rec, req)
	return rec
}

type statusWriteError struct {
	Code   string `json:"code"`
	Detail struct {
		Current string `json:"current"`
		Field   string `json:"field"`
	} `json:"detail"`
}

func decodeStatusWriteError(t *testing.T, rec *httptest.ResponseRecorder) statusWriteError {
	t.Helper()
	var body statusWriteError
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	return body
}

func assertThingStatus(t *testing.T, srv *Server, id string, want db.Status) {
	t.Helper()
	getRec := httptest.NewRecorder()
	srv.handler().ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "/api/things/"+id, nil))
	var after db.Thing
	require.NoError(t, json.Unmarshal(getRec.Body.Bytes(), &after))
	assert.Equal(t, want, after.Status)
}

// committed creates a thing with a declared goal — committed work whose status
// stays open (planning-ness derives from the goal, not a status flip).
func committed(t *testing.T, database *db.DB, title string) db.Thing {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: title, Goals: []db.GoalDeclaration{{Outcome: "land it", Verification: "verified"}}})
	require.NoError(t, err)
	return thing
}

// achieveFirstGoal stamps thing's one goal achieved — done requires at least
// one goal achieved, so any fixture that lands a thing done needs
// this first.
func achieveFirstGoal(t *testing.T, database *db.DB, thing db.Thing) db.Thing {
	t.Helper()
	require.Len(t, thing.Goals, 1, "achieveFirstGoal(%s): expected exactly one goal", thing.Title)
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	_, err = db.CreateStamp(conn, thing.Goals[0].ID, db.CreateStampParams{Verdict: db.VerdictAchieved})
	require.NoError(t, err)
	updated, err := db.GetThing(conn, thing.ID)
	require.NoError(t, err)
	return updated
}

// closed creates a committed thing already landed done, so a status write has a
// non-open `from` to guard on.
func closed(t *testing.T, database *db.DB, title string) db.Thing {
	t.Helper()
	thing := committed(t, database, title)
	thing = achieveFirstGoal(t, database, thing)
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	status := db.StatusDone
	updated, _, err := db.UpdateThing(conn, thing.ID, db.UpdateParams{Status: &status, Message: "landed"})
	require.NoError(t, err)
	return updated
}

func TestStatusWriteFlipsOnMatchingFrom(t *testing.T) {
	srv, database := newTestServer(t)
	thing := closed(t, database, "reopen me")

	// done → open is the non-terminal flip left in the disposition enum: a
	// reopen, needing no message.
	rec := postStatus(t, srv, thing.ID, `{"status":"open","from":"done"}`)

	require.Equal(t, http.StatusOK, rec.Code)
	var got db.Thing
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, db.Status("open"), got.Status, "a matching from flips the status")
}

// A dashboard write is made by the person at the browser, which locally is the
// configured owner, so it records the owner and no session rather than the
// environment that started the server.
func TestStatusWriteRecordsTheOwner(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "claude-code_9-9-9_agent")
	srv, database := newTestServer(t)
	srv.projects = Projects{Owner: "md"}
	thing := closed(t, database, "reopen as md")

	rec := postStatus(t, srv, thing.ID, `{"status":"open","from":"done","message":"reopening"}`)

	require.Equal(t, http.StatusOK, rec.Code)
	var got db.Thing
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, "md", got.UpdatedBy)
	assert.Empty(t, got.UpdatedSession)
}

func TestStatusWriteAcceptsMessageOnLiveTransition(t *testing.T) {
	srv, database := newTestServer(t)
	thing := closed(t, database, "note the move")

	// A message rides every write, not just terminal ones; a non-terminal target
	// carrying one must still succeed (the message lands as a comment).
	rec := postStatus(t, srv, thing.ID, `{"status":"open","from":"done","message":"reopening this"}`)

	require.Equal(t, http.StatusOK, rec.Code)
	var got db.Thing
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, db.Status("open"), got.Status, "a live transition with a message succeeds")
}

func TestStatusWriteStaleFromIs409(t *testing.T) {
	srv, database := newTestServer(t)
	thing := closed(t, database, "moved underneath")

	// The row holds "done"; the client thinks it's still "open".
	rec := postStatus(t, srv, thing.ID, `{"status":"canceled","from":"open","message":"scrap"}`)

	require.Equal(t, http.StatusConflict, rec.Code)
	body := decodeStatusWriteError(t, rec)
	assert.Equal(t, "conflict", body.Code)
	assert.Equal(t, "done", body.Detail.Current, "409 carries the live status")
	assertThingStatus(t, srv, thing.ID, db.StatusDone)
}

func TestStatusWriteTerminalNeedsMessage(t *testing.T) {
	srv, database := newTestServer(t)
	thing := committed(t, database, "finish me")
	thing = achieveFirstGoal(t, database, thing)

	// done is terminal; without a message the merged-document schema rejects it as
	// a 400 — the same outcome `things update` produces for a missing terminal
	// message.
	rec := postStatus(t, srv, thing.ID, `{"status":"done","from":"open"}`)
	require.Equal(t, http.StatusBadRequest, rec.Code)
	var body struct {
		Code string `json:"code"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "validation", body.Code)

	// With a message the same terminal transition succeeds.
	ok := postStatus(t, srv, thing.ID, `{"status":"done","from":"open","message":"landed"}`)
	require.Equal(t, http.StatusOK, ok.Code)
	var got db.Thing
	require.NoError(t, json.Unmarshal(ok.Body.Bytes(), &got))
	assert.Equal(t, db.Status("done"), got.Status)
}

func TestStatusWriteRejectsRetiredStatus(t *testing.T) {
	srv, database := newTestServer(t)
	thing := createThing(t, database, "no retired states")

	// planned left the authored enum (migration 031); the shared merged-document
	// schema rejects it the same way `things update` does.
	rec := postStatus(t, srv, thing.ID, `{"status":"planned","from":"open"}`)

	require.Equal(t, http.StatusBadRequest, rec.Code)
	body := decodeStatusWriteError(t, rec)
	assert.Equal(t, "validation", body.Code)
	assertThingStatus(t, srv, thing.ID, db.StatusOpen)
}

func TestStatusWriteRejectsTerminalWithoutMessageBeforePersisting(t *testing.T) {
	srv, database := newTestServer(t)
	thing := createThing(t, database, "no terminal message")

	rec := postStatus(t, srv, thing.ID, `{"status":"done","from":"open"}`)

	require.Equal(t, http.StatusBadRequest, rec.Code)
	body := decodeStatusWriteError(t, rec)
	assert.Equal(t, "validation", body.Code)
	assert.Equal(t, "message", body.Detail.Field)
	assertThingStatus(t, srv, thing.ID, db.StatusOpen)
}

// TestStatusWriteOpenDescendantsIs409 is the done-transition case: done is a
// strict completion gate, so a parent with an open child_of descendant still
// 409s rather than cascading. The cancel case (below) is the opposite —
// cascading is the point there.
func TestStatusWriteOpenDescendantsIs409(t *testing.T) {
	srv, database := newTestServer(t)
	parent := committed(t, database, "parent with live work")
	child := committed(t, database, "open child")
	linkChildOf(t, database, child.ID, parent.ID)

	// Closing the parent to done while an open child_of descendant remains hits
	// the strict completion gate — done never cascades, so it surfaces as a 409
	// (open_descendants), not a 500.
	rec := postStatus(t, srv, parent.ID, `{"status":"done","from":"open","message":"done?"}`)

	require.Equal(t, http.StatusConflict, rec.Code)
	var body struct {
		Code string `json:"code"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "open_descendants", body.Code)

	// The guard refuses before mutating: the parent still holds its status.
	getRec := httptest.NewRecorder()
	srv.handler().ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "/api/things/"+parent.ID, nil))
	var after db.Thing
	require.NoError(t, json.Unmarshal(getRec.Body.Bytes(), &after))
	assert.Equal(t, db.Status("open"), after.Status, "a 409 leaves the parent unchanged")
}

// TestStatusWriteTaskParentIs409 is the type-invariant case: canceling a plan
// whose task child is held by a second, non-qualifying parent would strand that
// task, so the write is refused. It is a state conflict like the two above, not
// a 500.
func TestStatusWriteTaskParentIs409(t *testing.T) {
	srv, database := newTestServer(t)
	closing := planFixture(t, database, "closing plan")
	outside := createThing(t, database, "outside note")
	task := taskFixture(t, database, "shared step", closing.ID)
	linkChildOf(t, database, task.ID, outside.ID)

	rec := postStatus(t, srv, closing.ID, `{"status":"canceled","from":"open","message":"dropping it"}`)

	require.Equal(t, http.StatusConflict, rec.Code)
	var body struct {
		Code string `json:"code"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "task_parent_required", body.Code)
	assertThingStatus(t, srv, closing.ID, db.StatusOpen)
}

// TestStatusWriteUnachievedGoalsIs409 mirrors the open_descendants case above:
// a goalless plan has nothing to consider finished, so done is refused as a
// state conflict (unachieved_goals), not a 500. The goal gate is plan-only —
// see TestStatusWriteNoteDoneNeedsOnlyMessage and
// TestStatusWriteTaskDoneNeedsOnlyMessage below for the other two types.
func TestStatusWriteUnachievedGoalsIs409(t *testing.T) {
	srv, database := newTestServer(t)
	thing := planFixture(t, database, "goalless plan")

	rec := postStatus(t, srv, thing.ID, `{"status":"done","from":"open","message":"done?"}`)

	require.Equal(t, http.StatusConflict, rec.Code)
	var body struct {
		Code string `json:"code"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "unachieved_goals", body.Code)

	assertThingStatus(t, srv, thing.ID, db.StatusOpen)
}

// TestStatusWriteNoteDoneNeedsOnlyMessage pins the type-conditional
// close gate at the web CAS path: a note carries no goal requirement,
// so a goalless one closes done via CAS on a message alone.
func TestStatusWriteNoteDoneNeedsOnlyMessage(t *testing.T) {
	srv, database := newTestServer(t)
	thing := createThing(t, database, "goalless note")
	require.Equal(t, db.TypeNote, thing.Type, "precondition: default type with no goals")

	rec := postStatus(t, srv, thing.ID, `{"status":"done","from":"open","message":"addressed directly"}`)

	require.Equal(t, http.StatusOK, rec.Code)
	assertThingStatus(t, srv, thing.ID, db.StatusDone)
}

// TestStatusWriteTaskDoneNeedsOnlyMessage mirrors the note case for a
// task: goalless, it still closes done via CAS on a message alone.
func TestStatusWriteTaskDoneNeedsOnlyMessage(t *testing.T) {
	srv, database := newTestServer(t)
	plan := planFixture(t, database, "container plan")
	task := taskFixture(t, database, "goalless task", plan.ID)

	rec := postStatus(t, srv, task.ID, `{"status":"done","from":"open","message":"step shipped"}`)

	require.Equal(t, http.StatusOK, rec.Code)
	assertThingStatus(t, srv, task.ID, db.StatusDone)
}

// TestStatusWriteCancelCascadesWithEffects is the cancel-transition case: a
// cancel over a parent with open child_of descendants succeeds in one request
// (no 409-then-retry) and reports what it closed via the response's effects
// list, sourced from the same db.EffectsFromClosure the CLI's `things update`
// uses.
func TestStatusWriteCancelCascadesWithEffects(t *testing.T) {
	srv, database := newTestServer(t)
	parent := committed(t, database, "parent with live work")
	child := committed(t, database, "open child")
	linkChildOf(t, database, child.ID, parent.ID)

	rec := postStatus(t, srv, parent.ID, `{"status":"canceled","from":"open","message":"scrapping this"}`)

	require.Equal(t, http.StatusOK, rec.Code, "a cancel cascades rather than 409ing")
	var body struct {
		db.Thing
		Effects []db.Effect `json:"effects"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, db.Status("canceled"), body.Status)
	require.Len(t, body.Effects, 1)
	assert.Equal(t, "cascaded_descendant", body.Effects[0].Relation)

	// The child is canceled too — the cascade actually landed, not just reported.
	getRec := httptest.NewRecorder()
	srv.handler().ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "/api/things/"+child.ID, nil))
	var childAfter db.Thing
	require.NoError(t, json.Unmarshal(getRec.Body.Bytes(), &childAfter))
	assert.Equal(t, db.Status("canceled"), childAfter.Status, "the cascade closes the open descendant")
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
	errorCode(t, srv, "nope", `{"status":"open","from":"open"}`, http.StatusNotFound, "not_found")
}

// from is mandatory: it's the status the compare-and-swap guards on. An omitted
// from is a missing-field 400, not a stale-view 409 against an empty guard.
func TestStatusWriteMissingFromIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := committed(t, database, "no from")
	errorCode(t, srv, thing.ID, `{"status":"open"}`, http.StatusBadRequest, "validation")
}

func TestStatusWriteMissingStatusIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := committed(t, database, "no status")
	errorCode(t, srv, thing.ID, `{"from":"open"}`, http.StatusBadRequest, "validation")
}

// DisallowUnknownFields rejects junk payloads as invalid_json (400), the same as
// malformed JSON — distinct from the validation path the missing-field cases hit.
func TestStatusWriteUnknownFieldIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := committed(t, database, "junk field")
	errorCode(t, srv, thing.ID, `{"status":"open","from":"open","bogus":1}`, http.StatusBadRequest, "invalid_json")
}

func TestStatusWriteMalformedJSONIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := committed(t, database, "malformed")
	errorCode(t, srv, thing.ID, `{not json`, http.StatusBadRequest, "invalid_json")
}

// An invalid status value is caught by the same merged-document schema check
// that guards declaration and terminal-message requirements, surfaced as a 400
// validation error — the same outcome as the CLI.
func TestStatusWriteInvalidStatusIs400(t *testing.T) {
	srv, database := newTestServer(t)
	thing := committed(t, database, "bad target")
	errorCode(t, srv, thing.ID, `{"status":"frobbed","from":"open"}`, http.StatusBadRequest, "validation")
}

func TestStatusWriteOversizeBodyIs413(t *testing.T) {
	srv, database := newTestServer(t)
	thing := committed(t, database, "too big")
	// A valid-JSON body past the 64 KiB cap: oversized, not malformed, so 413.
	big := `{"status":"open","from":"open","message":"` + strings.Repeat("x", 70<<10) + `"}`
	errorCode(t, srv, thing.ID, big, http.StatusRequestEntityTooLarge, "too_large")
}

func TestMetaServesStatusVocabularyFromEnums(t *testing.T) {
	srv, _ := newTestServer(t)

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/meta", nil))

	require.Equal(t, http.StatusOK, rec.Code)
	var body struct {
		Statuses  []string `json:"statuses"`
		Frontiers []string `json:"frontiers"`
		Terminal  []string `json:"terminal"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	// The control's options, filter vocabulary, and terminal set come straight from
	// the db enums — not a curated subset — so the UI can never drift from the
	// validators. frontiers is the derived-value set a status filter would match on,
	// served as its own key so a filter control and its matcher can share one writer.
	assert.Equal(t, db.ValidStatuses(), body.Statuses)
	assert.Equal(t, db.Frontiers(), body.Frontiers)
	assert.Equal(t, db.TerminalStatuses(), body.Terminal)
}

// The dashboard cannot read the terminal set at runtime and be done with it: it needs a
// glyph per terminal status to render one, so a new status means a client edit either
// way. What it can do is fail loudly instead of quietly. web/src/state.ts keys its glyph
// table by the terminal statuses, and everything downstream — whether a thing is drawn
// as closed, whether the list drops it, whether the progress strip counts it as
// finished — reads that table. A status added in Go and not there would leave the
// dashboard rendering it as live work with nothing failing, so pin the two together.
func TestClientTerminalGlyphTableMatchesEnum(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("..", "..", "web", "src", "state.ts"))
	require.NoError(t, err, "web/src/state.ts must be readable; update this path if the file moves")

	// Match the object literal, then its keys. Deliberately text rather than a TS
	// parser: the table is one line of literal keys by design, and a regex that stops
	// matching is a loud failure, not a silent pass.
	literal := regexp.MustCompile(`TERMINAL_GLYPH = \{([^}]*)\}`).FindSubmatch(source)
	require.NotNil(t, literal, "could not find the TERMINAL_GLYPH object literal in web/src/state.ts")
	var keys []string
	for _, m := range regexp.MustCompile(`(\w+):`).FindAllStringSubmatch(string(literal[1]), -1) {
		keys = append(keys, m[1])
	}

	assert.ElementsMatch(t, db.TerminalStatuses(), keys,
		"web/src/state.ts TERMINAL_GLYPH must have an entry per terminal status — add the new status and its glyph there")
}

func TestMetaServesScopeValues(t *testing.T) {
	srv, database := newTestServer(t)
	// Insert out of order so the assert genuinely pins the SQL's ORDER BY, not the
	// insertion order.
	createScoped(t, database, "beta thing", "project:beta")
	createScoped(t, database, "alpha thing", "project:alpha")

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/meta", nil))
	require.Equal(t, http.StatusOK, rec.Code)
	var body struct {
		Scopes []string `json:"scopes"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	// The scope selector is populated from this list — the distinct typed scope
	// ids across live things, sorted, shown raw (kind prefix visible).
	assert.Equal(t, []string{"project:alpha", "project:beta"}, body.Scopes)
}

// TestMetaServesTheStoreBehindTheServer pins the block a client reads to decide
// whether the page it is drawing can make real writes.
//
// Only the non-release side is asserted, because a single test binary compiles
// with one tag set and `go test` is untagged — the same bound
// devhelpers.TestIsReleaseDefaultsFalse documents. That is the side worth pinning
// anyway: it is the fail-safe one, and a binary that cannot reach the live store
// must never describe itself as being on it.
func TestMetaServesTheStoreBehindTheServer(t *testing.T) {
	srv, database := newTestServer(t)

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/meta", nil))

	require.Equal(t, http.StatusOK, rec.Code)
	var body struct {
		Store struct {
			Path string `json:"path"`
			Live bool   `json:"live"`
		} `json:"store"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	// The path names the database actually open, so a client can tell two
	// identical-looking pages apart by more than a colour.
	assert.Equal(t, database.Path(), body.Store.Path)
	assert.False(t, body.Store.Live)
}

func TestForestScopeFilter(t *testing.T) {
	srv, database := newTestServer(t)
	createScoped(t, database, "alpha thing", "project:alpha")
	createScoped(t, database, "beta thing", "project:beta")

	// scope= narrows to one project; the other project's root is absent.
	scoped := getForest(t, srv, "?scope=project:alpha")
	require.Len(t, scoped, 1)
	assert.Equal(t, "alpha thing", scoped[0].Thing.Title)

	// Omitting scope (and the explicit "all") returns every project.
	assert.Len(t, getForest(t, srv, ""), 2)
	assert.Len(t, getForest(t, srv, "?scope=all"), 2)
}

func getSearch(t *testing.T, srv *Server, query string) searchResponse {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/search"+query, nil))
	require.Equal(t, http.StatusOK, rec.Code)
	var got searchResponse
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	return got
}

func setThingUpdatedAt(t *testing.T, database *db.DB, thingID string, ms int64) {
	t.Helper()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)
	require.NoError(t, db.Exec(conn, "UPDATE things SET updated_at = ? WHERE id = ?", ms, thingID))
}

func TestSearchMatchesTitleWordsAndIDPrefixes(t *testing.T) {
	srv, database := newTestServer(t)
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	alpha, err := db.CreateThing(conn, db.CreateParams{
		Title:  "Alpha launch dashboard",
		Body:   db.NewProseLiteral("body-only needle"),
		Scopes: []string{"project:alpha"},
		Goals:  []db.GoalDeclaration{{Outcome: "goal-only needle", Verification: "check it"}},
	})
	require.NoError(t, err)
	_, err = db.CreateComment(conn, db.CreateCommentParams{Body: "comment-only needle"}, []string{alpha.ID})
	require.NoError(t, err)
	done, err := db.CreateThing(conn, db.CreateParams{
		Title: "Closed work", Status: db.StatusDone, Message: "accepted", Scopes: []string{"project:alpha"},
	})
	require.NoError(t, err)
	canceled, err := db.CreateThing(conn, db.CreateParams{
		Title: "Canceled work", Status: db.StatusCanceled, Message: "not needed", Scopes: []string{"project:alpha"},
	})
	require.NoError(t, err)
	shortOnly, err := db.CreateThing(conn, db.CreateParams{Title: "-"})
	require.NoError(t, err)
	database.Put(conn)

	words := getSearch(t, srv, "?q=dashboard%20alpha&scope=project:alpha")
	require.Len(t, words.Items, 1)
	assert.Equal(t, alpha.ID, words.Items[0].ID)
	assert.Empty(t, getSearch(t, srv, "?q=body-only%20needle").Items)
	assert.Empty(t, getSearch(t, srv, "?q=goal-only%20needle").Items)
	assert.Empty(t, getSearch(t, srv, "?q=comment-only%20needle").Items)

	for _, thing := range []db.Thing{alpha, done, canceled} {
		got := getSearch(t, srv, "?q="+strings.ToUpper(thing.ID[:2])+"&scope=project:alpha")
		assert.Contains(t, idsOf(got.Items), thing.ID, "two-character ID prefixes include every status")
	}
	oneCharacter := getSearch(t, srv, "?q="+shortOnly.ID[:1])
	assert.NotContains(t, idsOf(oneCharacter.Items), shortOnly.ID, "one-character ID prefixes aren't valid")
	assert.Empty(t, getSearch(t, srv, "?q="+alpha.ID[4:12]).Items, "ID matching is prefix-only")
	assert.Empty(t, getSearch(t, srv, "?q=dashboard&scope=project:beta").Items)
	missingScope := getSearch(t, srv, "?scope=project:missing")
	assert.Empty(t, missingScope.Items)
	assert.False(t, missingScope.HasMore)
	assert.Empty(t, getSearch(t, srv, "?q=dashboard&scope=project:missing").Items)
	assert.Equal(t, []string{alpha.ID}, idsOf(getSearch(t, srv, "?q=dashboard&scope=all").Items))
}

func TestSearchRanksTypedResults(t *testing.T) {
	srv, database := newTestServer(t)
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	exactLive, err := db.CreateThing(conn, db.CreateParams{Title: "Alpha Omega"})
	require.NoError(t, err)
	exactTerminal, err := db.CreateThing(conn, db.CreateParams{
		Title: "alpha omega", Status: db.StatusDone, Message: "accepted",
	})
	require.NoError(t, err)
	olderPhrase, err := db.CreateThing(conn, db.CreateParams{Title: "Ship alpha omega safely"})
	require.NoError(t, err)
	newerPhrase, err := db.CreateThing(conn, db.CreateParams{Title: "Review alpha omega today"})
	require.NoError(t, err)
	wordA, err := db.CreateThing(conn, db.CreateParams{Title: "Alpha bridge omega"})
	require.NoError(t, err)
	wordB, err := db.CreateThing(conn, db.CreateParams{Title: "Omega follows alpha"})
	require.NoError(t, err)
	database.Put(conn)

	setThingUpdatedAt(t, database, exactLive.ID, 100)
	setThingUpdatedAt(t, database, exactTerminal.ID, 500)
	setThingUpdatedAt(t, database, olderPhrase.ID, 200)
	setThingUpdatedAt(t, database, newerPhrase.ID, 300)
	setThingUpdatedAt(t, database, wordA.ID, 400)
	setThingUpdatedAt(t, database, wordB.ID, 400)

	wordIDs := []string{wordA.ID, wordB.ID}
	slices.Sort(wordIDs)
	want := []string{exactLive.ID, exactTerminal.ID, newerPhrase.ID, olderPhrase.ID, wordIDs[0], wordIDs[1]}
	assert.Equal(t, want, idsOf(getSearch(t, srv, "?q=alpha%20omega").Items))
}

func TestSearchRanksExactIDThenExactTitleThenIDPrefix(t *testing.T) {
	srv, database := newTestServer(t)
	target := createThing(t, database, "unrelated")
	exactIDTitle := createThing(t, database, target.ID)
	prefix := target.ID[:8]
	prefixTitle := createThing(t, database, prefix)
	phraseTitle := createThing(t, database, "work "+prefix+" later")

	exact := getSearch(t, srv, "?q="+target.ID)
	assert.Equal(t, []string{target.ID, exactIDTitle.ID}, idsOf(exact.Items))

	prefixResults := getSearch(t, srv, "?q="+prefix)
	require.Len(t, prefixResults.Items, 4)
	assert.Equal(t, prefixTitle.ID, prefixResults.Items[0].ID, "exact title ranks first")
	assert.Equal(t, target.ID, prefixResults.Items[1].ID, "ID prefix ranks before title phrases")
	assert.ElementsMatch(t, []string{exactIDTitle.ID, phraseTitle.ID}, idsOf(prefixResults.Items[2:]))
}

func TestSearchScopeMatchesVisibleForestClosure(t *testing.T) {
	srv, database := newTestServer(t)
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	alphaRoot, err := db.CreateThing(conn, db.CreateParams{Title: "alpha root", Scopes: []string{"project:alpha"}})
	require.NoError(t, err)
	child, err := db.CreateThing(conn, db.CreateParams{Title: "visible child needle", Scopes: []string{"project:beta"}})
	require.NoError(t, err)
	_, err = db.CreateEdge(conn, child.ID, alphaRoot.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)
	grandchild, err := db.CreateThing(conn, db.CreateParams{Title: "visible grandchild needle", Scopes: []string{"project:beta"}})
	require.NoError(t, err)
	_, err = db.CreateEdge(conn, grandchild.ID, child.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)
	outside, err := db.CreateThing(conn, db.CreateParams{Title: "visible child needle outside", Scopes: []string{"project:beta"}})
	require.NoError(t, err)
	database.Put(conn)

	got := getSearch(t, srv, "?q=visible%20child%20needle&scope=project:alpha")
	assert.Contains(t, idsOf(got.Items), child.ID)
	assert.NotContains(t, idsOf(got.Items), outside.ID)
	grandchildResult := getSearch(t, srv, "?q=visible%20grandchild%20needle&scope=project:alpha")
	assert.Equal(t, []string{grandchild.ID}, idsOf(grandchildResult.Items))

	recent := getSearch(t, srv, "?scope=project:alpha")
	assert.Contains(t, idsOf(recent.Items), child.ID, "scoped recents include descendants in the forest closure")
	assert.Contains(t, idsOf(recent.Items), grandchild.ID, "scoped recents include the full descendant closure")
	assert.NotContains(t, idsOf(recent.Items), outside.ID)
}

func TestSearchBlankReturnsAllStatusesByRecentActivity(t *testing.T) {
	srv, database := newTestServer(t)
	live := createThing(t, database, "live")
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	done, err := db.CreateThing(conn, db.CreateParams{Title: "done", Status: db.StatusDone, Message: "accepted"})
	require.NoError(t, err)
	canceled, err := db.CreateThing(conn, db.CreateParams{Title: "canceled", Status: db.StatusCanceled, Message: "dismissed"})
	require.NoError(t, err)
	database.Put(conn)
	setThingUpdatedAt(t, database, live.ID, 100)
	setThingUpdatedAt(t, database, done.ID, 300)
	setThingUpdatedAt(t, database, canceled.ID, 200)

	want := []string{done.ID, canceled.ID, live.ID}
	assert.Equal(t, want, idsOf(getSearch(t, srv, "").Items))
	assert.Equal(t, want, idsOf(getSearch(t, srv, "?q=%20%20").Items))
}

func TestSearchResponseIsBoundedAndStable(t *testing.T) {
	srv, database := newTestServer(t)
	for range searchResultLimit {
		createThing(t, database, "bounded result")
	}

	typed := getSearch(t, srv, "?q=bounded%20result")
	assert.Len(t, typed.Items, searchResultLimit)
	assert.False(t, typed.HasMore, "exactly 50 matches are not truncated")
	recent := getSearch(t, srv, "")
	assert.Len(t, recent.Items, searchResultLimit)
	assert.False(t, recent.HasMore, "exactly 50 recent things are not truncated")

	createThing(t, database, "bounded result")
	typed = getSearch(t, srv, "?q=bounded%20result")
	assert.Len(t, typed.Items, searchResultLimit)
	assert.True(t, typed.HasMore)
	recent = getSearch(t, srv, "")
	assert.Len(t, recent.Items, searchResultLimit)
	assert.True(t, recent.HasMore)

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/search?q=absent", nil))
	require.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `{"items":[],"has_more":false}`, rec.Body.String())
}

// TestGuardHostRejectsForeignHost covers the DNS-rebinding defense: once bound,
// the server answers loopback Host headers and rejects anything else with 403, so
// a malicious page that rebinds a DNS name to 127.0.0.1 can't drive the API.
func TestGuardHostRejectsForeignHost(t *testing.T) {
	srv, _ := newTestServer(t)
	// Simulate a bound server (Run normally sets this); the guard is inert until then.
	srv.boundAddr = "127.0.0.1:7717"

	serve := func(host string) int {
		req := httptest.NewRequest(http.MethodGet, "/api/version", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		srv.handler().ServeHTTP(rec, req)
		return rec.Code
	}

	assert.Equal(t, http.StatusForbidden, serve("evil.example.com"), "a foreign Host is rejected")
	for _, host := range []string{"127.0.0.1:7717", "127.0.0.1", "localhost:7717", "localhost", "[::1]:7717"} {
		assert.Equal(t, http.StatusOK, serve(host), "loopback Host %q passes", host)
	}
}

// postStatusFrom sends a status write the way a browser page would: with the
// given Host, content type and browser headers (Origin, Sec-Fetch-Site). The
// write reopens a done thing.
func postStatusFrom(t *testing.T, srv *Server, id, host, contentType string, browser map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/things/"+id+"/status",
		strings.NewReader(`{"status":"open","from":"done"}`))
	req.Host = host
	req.Header.Set("Content-Type", contentType)
	for k, v := range browser {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, req)
	return rec
}

// A page on another site can't write through the status endpoint, even though it
// targets the loopback address directly and so passes guardHost: a
// <form enctype="text/plain"> post, a fetch from a browser that sends
// Sec-Fetch-Site, and one from a browser old enough to send only Origin are all
// refused, and the thing keeps its status.
func TestStatusWriteRefusesCrossOriginBrowserRequests(t *testing.T) {
	srv, database := newTestServer(t)
	thing := closed(t, database, "target")

	for name, tt := range map[string]struct {
		contentType string
		browser     map[string]string
	}{
		"form post":                {"text/plain", map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}},
		"fetch":                    {"application/json", map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}},
		"old browser, Origin only": {"application/json", map[string]string{"Origin": "https://evil.example"}},
		"same site, other origin":  {"application/json", map[string]string{"Origin": "http://localhost:9999", "Sec-Fetch-Site": "same-site"}},
	} {
		rec := postStatusFrom(t, srv, thing.ID, "127.0.0.1:7717", tt.contentType, tt.browser)
		require.Equal(t, http.StatusForbidden, rec.Code, name)
		assert.Equal(t, "cross_origin", decodeStatusWriteError(t, rec).Code, name)
	}
	assertThingStatus(t, srv, thing.ID, db.StatusDone)
}

// A write whose body isn't declared JSON is refused, browser or not.
func TestStatusWriteNeedsJSONContentType(t *testing.T) {
	srv, database := newTestServer(t)
	thing := closed(t, database, "target")

	for _, ct := range []string{"", "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"} {
		rec := postStatusFrom(t, srv, thing.ID, "127.0.0.1:7717", ct, nil)
		require.Equal(t, http.StatusUnsupportedMediaType, rec.Code, "%q", ct)
		assert.Equal(t, "unsupported_media_type", decodeStatusWriteError(t, rec).Code, "%q", ct)
	}
	assertThingStatus(t, srv, thing.ID, db.StatusDone)
}

// A body-less write other than DELETE still needs the JSON content type: the
// exemption guardWrites makes for a 2025-11-25 MCP client's session DELETE
// doesn't open a way for a body-less POST, and a DELETE with a body is still a
// write whose body must be JSON.
func TestGuardWritesExemptsOnlyBodylessDelete(t *testing.T) {
	reached := false
	h := guardWrites(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached = true
		w.WriteHeader(http.StatusNoContent)
	}))
	send := func(method string, body io.Reader, browser map[string]string) int {
		reached = false
		req := httptest.NewRequest(method, "/md/things/mcp", body)
		for k, v := range browser {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}

	assert.Equal(t, http.StatusNoContent, send(http.MethodDelete, nil, nil), "a body-less DELETE passes")
	assert.True(t, reached)
	assert.Equal(t, http.StatusForbidden, send(http.MethodDelete, nil, map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}),
		"a cross-origin DELETE is refused")
	assert.False(t, reached)
	assert.Equal(t, http.StatusUnsupportedMediaType, send(http.MethodDelete, strings.NewReader("x"), nil), "a DELETE with a body needs JSON")
	assert.Equal(t, http.StatusUnsupportedMediaType, send(http.MethodPost, nil, nil), "a body-less POST needs JSON")
	assert.False(t, reached)
}

// The dashboard's own status control still writes: from the built UI the server
// serves (Origin matches Host), under the vite dev server (its proxy rewrites
// Host to this server but passes the page's Origin through, and the browser
// marks the request same-origin), and from a client that sends no Origin at all.
func TestStatusWriteAcceptsSameOriginAndNonBrowserRequests(t *testing.T) {
	srv, database := newTestServer(t)

	for name, browser := range map[string]map[string]string{
		"built UI":              {"Origin": "http://127.0.0.1:7718", "Sec-Fetch-Site": "same-origin"},
		"built UI, old browser": {"Origin": "http://127.0.0.1:7718"},
		"vite dev server":       {"Origin": "http://localhost:5173", "Sec-Fetch-Site": "same-origin"},
		"curl":                  nil,
	} {
		thing := closed(t, database, name)
		rec := postStatusFrom(t, srv, thing.ID, "127.0.0.1:7718", "application/json; charset=utf-8", browser)
		require.Equal(t, http.StatusOK, rec.Code, "%s: %s", name, rec.Body.String())
		assertThingStatus(t, srv, thing.ID, db.StatusOpen)
	}
}

func TestWriteJSONDoesNotEscapeHTMLSensitiveCharacters(t *testing.T) {
	rec := httptest.NewRecorder()
	writeJSON(rec, http.StatusOK, map[string]string{"value": "r&d<review>"})

	assert.Equal(t, `{"value":"r&d<review>"}`+"\n", rec.Body.String())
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

// TestForestRowCarriesUpdatedIdentity pins the wire data the web "who last
// touched this" view reads: an in-flight row carries its actor · session in
// updated_identity. The client renders the badge from it (forest.ts). This test
// doesn't assert the forest endpoint's sibling order.
func TestForestRowCarriesUpdatedIdentity(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "picker")
	t.Setenv("THINGS_SESSION", "")
	t.Setenv("CLAUDE_CODE_SESSION_ID", "")

	srv, database := newTestServer(t)
	idle := createThing(t, database, "idle work")
	worked := createThing(t, database, "worked item")
	func() {
		conn, err := database.Conn(context.Background())
		require.NoError(t, err)
		defer database.Put(conn)
		planType := db.TypePlan
		_, _, err = db.UpdateThing(conn, worked.ID, db.UpdateParams{Type: &planType, Goals: &[]db.GoalDeclaration{{Outcome: "ship it", Verification: "verified"}}})
		require.NoError(t, err)
	}()

	forest := getForest(t, srv, "")
	byID := map[string]*view.ForestNode{}
	for _, n := range forest {
		byID[n.Thing.ID] = n
	}

	require.Contains(t, byID, worked.ID)
	assert.Equal(t, db.Status("open"), byID[worked.ID].Thing.Status)
	require.Contains(t, byID, idle.ID)
	assert.Equal(t, db.TypePlan, byID[worked.ID].Thing.Type, "forest rows carry the authored type")
	assert.Equal(t, db.TypeNote, byID[idle.ID].Thing.Type, "forest rows carry the authored type")
	// The identity rides on the wire as the composite the client shows on the
	// worked row; the idle row's update carried the same actor.
	assert.Equal(t, "picker", byID[worked.ID].Thing.UpdatedIdentity)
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
	// The SPA renders type on the detail pane, so it has to survive the wire.
	assert.Equal(t, db.TypeNote, thing.Type)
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
		parent, err := db.CreateThing(conn, db.CreateParams{Title: "the plan", Body: db.NewProseLiteral("plan context inherited down")})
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

// TestThingByIDIncludesGoalsWithDerivedState asserts the detail endpoint carries
// each goal with its derived review state — condition for cesn1w5c0asjytg4. A
// freshly declared goal reads state "declared"; stamping it approved advances
// state; editing the goal's text afterward moves its content_digest off the
// stamp's bound_digest, so goals_current drops state back to "declared" — the
// edited-since-approved case the SPA has to surface.
func TestThingByIDIncludesGoalsWithDerivedState(t *testing.T) {
	srv, database := newTestServer(t)

	var goalID string
	created := func() db.Thing {
		conn, err := database.Conn(context.Background())
		require.NoError(t, err)
		defer database.Put(conn)
		thing, err := db.CreateThing(conn, db.CreateParams{
			Title: "ship the checklist",
			Goals: []db.GoalDeclaration{{Outcome: "goals render in the web dashboard", Verification: "load the detail pane and look"}},
		})
		require.NoError(t, err)
		require.Len(t, thing.Goals, 1)
		goalID = thing.Goals[0].ID
		return thing
	}()

	fetch := func() db.Goal {
		rec := httptest.NewRecorder()
		srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/things/"+created.ID, nil))
		require.Equal(t, http.StatusOK, rec.Code)
		var got db.Thing
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
		require.Len(t, got.Goals, 1)
		return got.Goals[0]
	}

	g := fetch()
	assert.Equal(t, "declared", g.State, "an unstamped goal reads declared")

	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	_, err = db.CreateStamp(conn, goalID, db.CreateStampParams{Verdict: db.VerdictApproved})
	require.NoError(t, err)
	database.Put(conn)

	g = fetch()
	assert.Equal(t, "approved", g.State, "an approved stamp advances the derived state")

	conn, err = database.Conn(context.Background())
	require.NoError(t, err)
	_, _, err = db.UpdateThing(conn, created.ID, db.UpdateParams{
		Goals: &[]db.GoalDeclaration{{ID: &goalID, Outcome: "goals render in the web dashboard, revised"}}})
	require.NoError(t, err)
	database.Put(conn)

	g = fetch()
	assert.Equal(t, "declared", g.State, "the edit voided the approval, so state drops back to declared")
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

	// Run binds asynchronously, so wait for the address to be recorded.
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

// TestServesSPAForDeepLink pins the deep-link fallback: a client-router URL that
// is not a built asset must cold-load the SPA shell (index.html), not 404, so a
// refresh or a pasted /scope/…/thing/… link boots the app and resolves the route.
func TestServesSPAForDeepLink(t *testing.T) {
	srv, _ := newTestServer(t)

	for _, path := range []string{"/scope/project:alpha/thing/abc123", "/thing/abc123"} {
		rec := httptest.NewRecorder()
		srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		require.Equal(t, http.StatusOK, rec.Code, "deep link %s should serve the shell", path)
		assert.Contains(t, rec.Body.String(), `<div id="root">`, "deep link %s serves index.html", path)
	}
}

// TestServesRealAssetAsItself guards the other spaHandler branch: a request for a
// genuinely built asset must serve that asset's own bytes, not be rewritten to the
// shell. A regression that fell everything through to index.html would pass the
// deep-link test but break the page; this catches it. The asset path is read out
// of index.html so it tracks the build's hashed filename.
func TestServesRealAssetAsItself(t *testing.T) {
	srv, _ := newTestServer(t)

	indexRec := httptest.NewRecorder()
	srv.handler().ServeHTTP(indexRec, httptest.NewRequest(http.MethodGet, "/", nil))
	require.Equal(t, http.StatusOK, indexRec.Code)
	asset := scriptSrc(t, indexRec.Body.String())

	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, asset, nil))
	require.Equal(t, http.StatusOK, rec.Code)
	// The built module is JavaScript, not the HTML shell — proves the asset served
	// itself rather than falling through to index.html.
	assert.NotContains(t, rec.Body.String(), `<div id="root">`, "a real asset must serve itself, not the shell")
	assert.Contains(t, rec.Header().Get("Content-Type"), "javascript")
}

// scriptSrc pulls the first <script src="…"> URL out of the SPA shell so the
// asset test can fetch whatever hashed bundle the current build emitted.
func scriptSrc(t *testing.T, html string) string {
	t.Helper()
	_, after, found := strings.Cut(html, `<script type="module"`)
	require.True(t, found, "index.html should carry a module script")
	_, after, found = strings.Cut(after, `src="`)
	require.True(t, found, "module script should have a src")
	src, _, found := strings.Cut(after, `"`)
	require.True(t, found, "module src should be quoted")
	return src
}

// TestThingScopeEndpoint covers the /api/things/{id}/scope endpoint the canonical
// /thing/<id> entry calls: it returns a scope drawn from the thing's scopes.
func TestThingScopeEndpoint(t *testing.T) {
	srv, database := newTestServer(t)
	thing := createScoped(t, database, "scoped work", "project:gamma")

	assert.Equal(t, "project:gamma", thingScope(t, srv, thing.ID), "the only scope is the resolved one")
}

// TestThingScopeEndpointPrefersCwd drives the multi-scope branch through the
// endpoint (not just the pure resolver), proving the handler actually passes the
// server's cwdScopes into resolveThingScope.
func TestThingScopeEndpointPrefersCwd(t *testing.T) {
	srv, database := newTestServer(t)
	// project:zeta sorts after project:alpha, so it only wins if the cwd preference
	// is wired through. Set cwdScopes directly (same-package test).
	srv.cwdScopes = []string{"project:zeta"}

	thing := func() db.Thing {
		conn, err := database.Conn(context.Background())
		require.NoError(t, err)
		defer database.Put(conn)
		thing, err := db.CreateThing(conn, db.CreateParams{
			Title:  "multi-home",
			Scopes: []string{"project:alpha", "project:zeta"},
		})
		require.NoError(t, err)
		return thing
	}()

	assert.Equal(t, "project:zeta", thingScope(t, srv, thing.ID), "the cwd-shared scope wins over the lexicographic primary")
}

// TestThingScopeEndpointScopeless asserts a scopeless thing resolves to "" through
// the endpoint, so the client falls back to the all-scopes view.
func TestThingScopeEndpointScopeless(t *testing.T) {
	srv, database := newTestServer(t)
	thing := createThing(t, database, "no scope")
	assert.Equal(t, "", thingScope(t, srv, thing.ID))
}

// thingScope drives the scope endpoint and returns the resolved scope.
func thingScope(t *testing.T, srv *Server, id string) string {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/things/"+id+"/scope", nil))
	require.Equal(t, http.StatusOK, rec.Code)
	var body struct {
		Scope string `json:"scope"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	return body.Scope
}

func TestThingScopeMissingIs404(t *testing.T) {
	srv, _ := newTestServer(t)
	rec := httptest.NewRecorder()
	srv.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/things/nope/scope", nil))
	require.Equal(t, http.StatusNotFound, rec.Code)
}

func TestResolveThingScope(t *testing.T) {
	t.Run("scopeless resolves empty", func(t *testing.T) {
		assert.Equal(t, "", resolveThingScope(nil, []string{"project:a"}))
	})
	t.Run("single scope is the resolved one", func(t *testing.T) {
		assert.Equal(t, "project:only", resolveThingScope([]string{"project:only"}, nil))
	})
	t.Run("prefers a scope shared with the cwd", func(t *testing.T) {
		// project:zeta sorts last, but it's the cwd scope, so it wins over the
		// lexicographic primary.
		got := resolveThingScope([]string{"project:alpha", "project:zeta"}, []string{"project:zeta"})
		assert.Equal(t, "project:zeta", got)
	})
	t.Run("cwd preference walks cwd order", func(t *testing.T) {
		// The thing shares the second cwd scope; the first cwd scope isn't one of
		// the thing's, so resolution moves on to it deterministically.
		got := resolveThingScope([]string{"project:beta"}, []string{"project:other", "project:beta"})
		assert.Equal(t, "project:beta", got)
	})
	t.Run("falls back to the lexicographic primary off the cwd", func(t *testing.T) {
		got := resolveThingScope([]string{"project:gamma", "project:alpha", "project:beta"}, []string{"project:elsewhere"})
		assert.Equal(t, "project:alpha", got)
	})
}
