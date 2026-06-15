package git

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/sync/engine"
)

func setupBareRemote(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	remote := filepath.Join(dir, "remote.git")
	out, err := exec.Command("git", "init", "--bare", remote).CombinedOutput()
	require.NoErrorf(t, err, "git init bare: %s", out)
	return remote
}

// makeEngine builds an Engine plus a fresh local DB, against a bare remote.
func makeEngine(t *testing.T, name string) (*Engine, *db.DB, string) {
	t.Helper()
	remote := setupBareRemote(t)
	gitDir := filepath.Join(t.TempDir(), name+"-engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{}, "01actor-"+name)
	require.NoError(t, err)
	localPath := filepath.Join(t.TempDir(), name+"-local.db")
	local, err := db.Open(localPath)
	require.NoError(t, err)
	t.Cleanup(func() { local.Close() })
	populate(t, local)
	return eng, local, localPath
}

func TestEnginePullFromEmptyRemoteReturnsEmptySnapshot(t *testing.T) {
	eng, _, _ := makeEngine(t, "a")
	snap, err := eng.Pull(context.Background())
	require.NoError(t, err)
	require.NotNil(t, snap)
	assert.NotEmpty(t, snap.Path)
}

func TestEnginePushThenPullRoundTrip(t *testing.T) {
	eng, local, localPath := makeEngine(t, "b")

	require.NoError(t, eng.Push(context.Background(), engineSnap(localPath)))

	// Pull into a fresh engine pointed at the same remote.
	gitDir2 := filepath.Join(t.TempDir(), "b2-engine.git")
	eng2, err := New(Config{Remote: eng.cfg.Remote, Branch: "main", GitDir: gitDir2}, State{}, "01actor-b2")
	require.NoError(t, err)
	snap, err := eng2.Pull(context.Background())
	require.NoError(t, err)
	require.NotNil(t, snap)

	// Compare exported NDJSON of local vs snapshot — must match byte-for-byte.
	fa, err := Export(context.Background(), local, "01actor-b", "2026-05-15T20:00:00.000Z")
	require.NoError(t, err)
	snapDB, err := db.Open(snap.Path)
	require.NoError(t, err)
	defer snapDB.Close()
	fb, err := Export(context.Background(), snapDB, "01actor-b", "2026-05-15T20:00:00.000Z")
	require.NoError(t, err)
	assert.Equal(t, string(fa.Things), string(fb.Things), "things")
	assert.Equal(t, string(fa.Properties), string(fb.Properties), "properties")
	assert.Equal(t, string(fa.Edges), string(fb.Edges), "edges")
	assert.Equal(t, string(fa.Changes), string(fb.Changes), "changes")
	assert.Equal(t, string(fa.Facets), string(fb.Facets), "facets")
}

func TestEnginePushIdempotent(t *testing.T) {
	eng, _, localPath := makeEngine(t, "c")
	ctx := context.Background()
	require.NoError(t, eng.Push(ctx, engineSnap(localPath)))
	before := eng.state.LastCommit
	// Second push of identical content short-circuits via tree-equality check.
	require.NoError(t, eng.Push(ctx, engineSnap(localPath)))
	assert.Equal(t, before, eng.state.LastCommit, "LastCommit should not change on no-op push")
}

func TestEnginePushRejectsNonFastForward(t *testing.T) {
	// Two engines sharing one remote. A pushes genesis. B, having never
	// pulled, tries to push a parentless commit -> non-ff rejection.
	remote := setupBareRemote(t)
	gitA := filepath.Join(t.TempDir(), "a.git")
	gitB := filepath.Join(t.TempDir(), "b.git")
	engA, err := New(Config{Remote: remote, Branch: "main", GitDir: gitA}, State{}, "01actor-a")
	require.NoError(t, err)
	engB, err := New(Config{Remote: remote, Branch: "main", GitDir: gitB}, State{}, "01actor-b")
	require.NoError(t, err)
	pathA := filepath.Join(t.TempDir(), "a.db")
	pathB := filepath.Join(t.TempDir(), "b.db")
	dbA, err := db.Open(pathA)
	require.NoError(t, err)
	defer dbA.Close()
	dbB, err := db.Open(pathB)
	require.NoError(t, err)
	defer dbB.Close()
	populate(t, dbA)
	populate(t, dbB)

	ctx := context.Background()
	require.NoError(t, engA.Push(ctx, engineSnap(pathA)))
	err = engB.Push(ctx, engineSnap(pathB))
	assert.True(t, IsPushRejected(err), "expected PushRejectedError, got %v", err)

	// After B Pulls, its LastCommit advances and a subsequent Push chains on
	// A's commit and succeeds. Mutate B's DB so the tree differs.
	_, err = engB.Pull(ctx)
	require.NoError(t, err)
	conn, err := dbB.Conn(ctx)
	require.NoError(t, err)
	require.NoError(t, db.Exec(conn, "UPDATE things SET updated_at = 9999 WHERE id = '01a'"))
	dbB.Put(conn)
	require.NoError(t, engB.Push(ctx, engineSnap(pathB)))

	// Remote history should have two commits, parent-linked.
	parent, err := runGitOut(gitB, "rev-parse", engB.state.LastCommit+"^")
	require.NoError(t, err)
	assert.Equal(t, engA.state.LastCommit, strings.TrimSpace(parent),
		"B's commit should be parented on A's commit")
}

func TestEnginePushChainsHistory(t *testing.T) {
	// Same engine pushing twice produces a 2-commit chain on the remote, no
	// force, no orphan roots.
	eng, local, localPath := makeEngine(t, "chain")
	ctx := context.Background()
	require.NoError(t, eng.Push(ctx, engineSnap(localPath)))
	first := eng.state.LastCommit

	// Mutate so the second push isn't a no-op.
	conn, err := local.Conn(ctx)
	require.NoError(t, err)
	require.NoError(t, db.Exec(conn, "UPDATE things SET updated_at = 9999 WHERE id = '01a'"))
	local.Put(conn)

	require.NoError(t, eng.Push(ctx, engineSnap(localPath)))
	second := eng.state.LastCommit
	assert.NotEqual(t, first, second, "second push should advance LastCommit")
	parent, err := runGitOut(eng.cfg.GitDir, "rev-parse", second+"^")
	require.NoError(t, err)
	assert.Equal(t, first, strings.TrimSpace(parent), "parent of second commit should be first")
}

func engineSnap(path string) *engine.Snapshot {
	return &engine.Snapshot{Path: path}
}

// currentSchemaVersion is the local binary's wire version: the PRAGMA
// user_version a freshly-migrated DB reports. Tests stamp their fixtures with it
// so they track the schema rather than a hard-coded constant.
func currentSchemaVersion(t *testing.T) int {
	t.Helper()
	d := openTestDB(t, "ver.db")
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)
	v, err := db.SchemaVersion(conn)
	require.NoError(t, err)
	return v
}

func TestEngineResetRemoteForcePublishesParentlessRoot(t *testing.T) {
	// The stuck-remote case: a remote left carrying an older, unpullable payload
	// (a pre-squash version below the local baseline of 1, with retired statuses).
	// ResetRemote discards it and republishes local as a fresh parentless root at
	// the current wire version.
	ctx := context.Background()
	remote := setupBareRemote(t)
	stale := writeSyntheticCommit(t, remote, map[string][]byte{
		"things.ndjson":     []byte(`{"id":"01stale","title":"stale","status":"open","created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","updated_by":"01actor-stale"}` + "\n"),
		"properties.ndjson": nil,
		"edges.ndjson":      nil,
		"meta.json":         []byte(`{"schema_version":0}` + "\n"),
	})

	gitDir := filepath.Join(t.TempDir(), "reset-engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{}, "01actor-reset")
	require.NoError(t, err)
	localPath := filepath.Join(t.TempDir(), "reset-local.db")
	local, err := db.Open(localPath)
	require.NoError(t, err)
	defer local.Close()
	populate(t, local)

	// Precondition: a normal Pull genuinely refuses the stale remote — proving
	// the remote is stuck and reset is the recovery path, not a convenience.
	_, perr := eng.Pull(ctx)
	require.ErrorIs(t, perr, ErrSchemaTooOld)

	res, err := eng.ResetRemote(ctx, engineSnap(localPath))
	require.NoError(t, err)
	require.NotNil(t, res)
	commit := res.Commit
	require.NotEmpty(t, commit)
	assert.Positive(t, res.Things, "published row counts are surfaced")
	assert.NotEqual(t, stale, commit, "reset must replace the stale commit")
	assert.Equal(t, commit, eng.state.LastCommit, "LastCommit advances to the new root")

	// The remote head is the new commit.
	remoteHead, err := runGitOut(remote, "rev-parse", "refs/heads/main")
	require.NoError(t, err)
	assert.Equal(t, commit, strings.TrimSpace(remoteHead), "remote branch points at the reset commit")

	// The reset commit is parentless (a root) — rev-parse of its first parent fails.
	_, parentErr := runGitOut(remote, "rev-parse", commit+"^")
	assert.Error(t, parentErr, "reset commit must be a parentless root")

	// It carries the current wire version.
	metaBytes, err := runGitOutBytes(remote, "show", commit+":meta.json")
	require.NoError(t, err)
	assert.Contains(t, string(metaBytes), fmt.Sprintf(`"schema_version": %d`, currentSchemaVersion(t)))

	// A follow-up plain Push of the same DB is a no-op: the tree matches
	// LastCommit's tree, so Push short-circuits without advancing LastCommit.
	require.NoError(t, eng.Push(ctx, engineSnap(localPath)))
	assert.Equal(t, commit, eng.state.LastCommit, "follow-up push after reset is a no-op")
}

func TestEngineResetRemoteRefusesEmptyBaseline(t *testing.T) {
	// The integrity floor: reset must never publish an empty baseline over a
	// remote that holds real history — an empty local DB is almost always a
	// wrong THINGS_DB, not an intentional wipe.
	ctx := context.Background()
	remote := setupBareRemote(t)
	seeded := writeSyntheticCommit(t, remote, map[string][]byte{
		"things.ndjson":     []byte(`{"id":"01keep","title":"keep me","status":"planned","outcome":"x","created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","updated_by":"01actor"}` + "\n"),
		"properties.ndjson": nil,
		"edges.ndjson":      nil,
		"meta.json":         fmt.Appendf(nil, `{"schema_version":%d}`+"\n", currentSchemaVersion(t)),
	})

	gitDir := filepath.Join(t.TempDir(), "empty-reset.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{}, "01actor-empty")
	require.NoError(t, err)

	// A fresh, migrated-but-empty local DB (zero things).
	emptyPath := filepath.Join(t.TempDir(), "empty.db")
	emptyDB, err := db.Open(emptyPath)
	require.NoError(t, err)
	defer emptyDB.Close()

	res, err := eng.ResetRemote(ctx, engineSnap(emptyPath))
	require.Error(t, err)
	assert.Nil(t, res)
	assert.Contains(t, err.Error(), "empty baseline")

	// The remote head is untouched — the refused reset never reached git.
	head, herr := runGitOut(remote, "rev-parse", "refs/heads/main")
	require.NoError(t, herr)
	assert.Equal(t, seeded, strings.TrimSpace(head), "remote must be untouched after a refused reset")
	assert.Empty(t, eng.state.LastCommit, "LastCommit must not advance on a refused reset")
}

// writeSyntheticCommit commits files as a parentless refs/heads/main in the
// bare repo at remote — used for snapshots the engine itself wouldn't produce.
func writeSyntheticCommit(t *testing.T, remote string, files map[string][]byte) string {
	t.Helper()
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)

	var tree bytes.Buffer
	for _, n := range names {
		sha, err := hashObject(remote, files[n])
		require.NoErrorf(t, err, "hash-object %s", n)
		fmt.Fprintf(&tree, "100644 blob %s\t%s\n", sha, n)
	}
	treeSHA, err := runGitInOut(remote, tree.Bytes(), "mktree")
	require.NoError(t, err)
	treeSHA = strings.TrimSpace(treeSHA)
	commitSHA, err := runGitInOut(remote, []byte("synthetic\n"), "commit-tree", treeSHA)
	require.NoError(t, err)
	commitSHA = strings.TrimSpace(commitSHA)
	require.NoError(t, runGit(remote, "update-ref", "refs/heads/main", commitSHA))
	return commitSHA
}

func TestEnginePullRefusesOlderSchema(t *testing.T) {
	// A pre-squash snapshot carries a version below the local baseline of 1 (and
	// the retired status enum). The cross-version gate refuses the older snapshot
	// rather than importing dead data.
	remote := setupBareRemote(t)
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.ndjson":     []byte(`{"id":"01preA","title":"pre-squash thing","status":"open","created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","updated_by":"01actor-pre"}` + "\n"),
		"properties.ndjson": nil,
		"edges.ndjson":      nil,
		"meta.json":         []byte(`{"schema_version":0}` + "\n"),
	})

	gitDir := filepath.Join(t.TempDir(), "engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{}, "01actor-local")
	require.NoError(t, err)

	_, err = eng.Pull(context.Background())
	assert.ErrorIs(t, err, ErrSchemaTooOld)
	assert.Contains(t, err.Error(), "upgrade", "refusal must guide the user to upgrade")
}

func TestEnginePullRefusesNewerSchema(t *testing.T) {
	remote := setupBareRemote(t)
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.ndjson":     nil,
		"properties.ndjson": nil,
		"edges.ndjson":      nil,
		"meta.json":         []byte(`{"schema_version":99}` + "\n"),
	})

	gitDir := filepath.Join(t.TempDir(), "engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{}, "01actor-local")
	require.NoError(t, err)

	_, err = eng.Pull(context.Background())
	assert.ErrorIs(t, err, ErrSchemaTooNew)
	assert.Contains(t, err.Error(), "upgrade", "refusal must guide the user to upgrade")
}

func TestEnginePullToleratesMissingOptionalFiles(t *testing.T) {
	// A current-version snapshot that entirely omits the optional wire files
	// (changes.ndjson, facets.ndjson) and carries empty properties/edges still
	// imports cleanly. Guards the optional-file tolerance in Pull, which the
	// version-refusal rewrite would otherwise leave untested. Uses the live
	// schema version so it tracks the enum import actually accepts.
	remote := setupBareRemote(t)
	meta := fmt.Appendf(nil, `{"schema_version":%d}`+"\n", currentSchemaVersion(t))
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.ndjson":     []byte(`{"id":"01okA","title":"v4 thing","status":"planned","outcome":"ship","created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","updated_by":"01actor"}` + "\n"),
		"properties.ndjson": nil,
		"edges.ndjson":      nil,
		// changes.ndjson and facets.ndjson omitted from the tree entirely.
		"meta.json": meta,
	})

	gitDir := filepath.Join(t.TempDir(), "engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{}, "01actor-local")
	require.NoError(t, err)

	snap, err := eng.Pull(context.Background())
	require.NoError(t, err)
	require.NotNil(t, snap)

	snapDB, err := db.Open(snap.Path)
	require.NoError(t, err)
	defer snapDB.Close()
	conn, err := snapDB.Conn(context.Background())
	require.NoError(t, err)
	defer snapDB.Put(conn)

	assert.Equal(t, 1, countRows(t, conn, "things"), "thing imports despite missing optional files")
	assert.Equal(t, 0, countRows(t, conn, "changes"), "omitted changes.ndjson -> no change rows")
}

func countRows(t *testing.T, conn *sqlite.Conn, table string) int {
	t.Helper()
	var n int
	require.NoError(t, db.QueryRow(conn, "SELECT COUNT(*) FROM "+table, func(stmt *sqlite.Stmt) error {
		n = stmt.ColumnInt(0)
		return nil
	}))
	return n
}
