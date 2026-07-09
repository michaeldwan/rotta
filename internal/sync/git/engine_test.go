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
	require.NoError(t, configureCommitIdentity(remote))
	return remote
}

// makeEngine builds an Engine plus a fresh local DB, against a bare remote.
func makeEngine(t *testing.T, name string) (*Engine, *db.DB, string) {
	t.Helper()
	remote := setupBareRemote(t)
	gitDir := filepath.Join(t.TempDir(), name+"-engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{})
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
	eng2, err := New(Config{Remote: eng.cfg.Remote, Branch: "main", GitDir: gitDir2}, State{})
	require.NoError(t, err)
	snap, err := eng2.Pull(context.Background())
	require.NoError(t, err)
	require.NotNil(t, snap)

	// Compare exported JSON Lines of local vs snapshot — must match byte-for-byte.
	fa, err := Export(context.Background(), local, nil)
	require.NoError(t, err)
	snapDB, err := db.Open(snap.Path)
	require.NoError(t, err)
	defer snapDB.Close()
	fb, err := Export(context.Background(), snapDB, nil)
	require.NoError(t, err)
	assert.Equal(t, string(fa.Things), string(fb.Things), "things")
	assert.Equal(t, string(fa.Properties), string(fb.Properties), "properties")
	assert.Equal(t, string(fa.Edges), string(fb.Edges), "edges")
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
	engA, err := New(Config{Remote: remote, Branch: "main", GitDir: gitA}, State{})
	require.NoError(t, err)
	engB, err := New(Config{Remote: remote, Branch: "main", GitDir: gitB}, State{})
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
	// Diverge B's data so its genesis commit differs from A's. Both engines run
	// on this one test host, so they share user@host in the commit subject;
	// with byte-identical data their parentless commits would land on the same
	// SHA and git would treat B's push as already-up-to-date rather than a
	// non-fast-forward. Distinct data is the realistic divergence (two machines
	// rarely hold identical DBs); the rejection under test is git's, keyed on B
	// never having pulled A's commit.
	connB, err := dbB.Conn(ctx)
	require.NoError(t, err)
	require.NoError(t, db.Exec(connB, "UPDATE things SET title = 'Beta-B' WHERE id = '01b'"))
	dbB.Put(connB)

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
	v, err := db.DatabaseSchemaVersion(conn)
	require.NoError(t, err)
	return v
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

func TestEnginePullForwardMigratesOlderSchema(t *testing.T) {
	ctx := context.Background()
	// Build a v1-shaped dump: open a DB at the baseline schema (001 only, before
	// the edges.created_at INTEGER conversion in 002), seed a thing pair and an
	// edge with known LWW stamps, and export it. Export stamps meta with the v1
	// wire version, and edges.created_at is the v1 TEXT/ISO shape.
	v1Path := filepath.Join(t.TempDir(), "v1.db")
	v1, err := db.OpenAtVersion(v1Path, 1)
	require.NoError(t, err)
	conn, err := v1.Conn(ctx)
	require.NoError(t, err)
	require.NoError(t, db.Exec(conn, "INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES ('01a','A','','observed',1000,1500,'01actor-a')"))
	require.NoError(t, db.Exec(conn, "INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES ('01b','B','','observed',1000,1500,'01actor-a')"))
	require.NoError(t, db.Exec(conn, "INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('01a','01b','blocks','2026-01-01T00:00:00.000Z','01actor-a',1500,'01actor-a')"))
	files, err := Export(ctx, v1, nil)
	require.NoError(t, err)
	v1.Put(conn)
	require.NoError(t, v1.Close())
	require.Contains(t, string(files.Meta), `"schema_version": 1`, "dump is stamped at the v1 wire version")

	remote := setupBareRemote(t)
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.jsonl":     files.Things,
		"properties.jsonl": files.Properties,
		"edges.jsonl":      files.Edges,
		"comments.jsonl":   files.Comments,
		"facets.jsonl":     files.Facets,
		"meta.json":         files.Meta,
	})

	gitDir := filepath.Join(t.TempDir(), "fwd-engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{})
	require.NoError(t, err)

	snap, err := eng.Pull(ctx)
	require.NoError(t, err, "pull forward-migrates an older remote instead of refusing it")
	require.NotNil(t, snap)

	snapDB, err := db.Open(snap.Path)
	require.NoError(t, err)
	defer snapDB.Close()
	sconn, err := snapDB.Conn(ctx)
	require.NoError(t, err)
	defer snapDB.Put(sconn)

	// The snapshot was carried forward to the local schema version.
	ver, err := db.DatabaseSchemaVersion(sconn)
	require.NoError(t, err)
	assert.Equal(t, db.TargetSchemaVersion(), ver, "snapshot forward-migrated to the local schema version")

	// The edge rode through the 001->002 rebuild: created_at is now INTEGER, and
	// its LWW stamps are untouched (002 copies updated_at/updated_by through, so
	// no migrated row looks freshly edited to the merge LWW).
	// The blocks edge is the only edge; query it without an id predicate, since
	// forward-migration also runs 011, which remaps source_id/target_id off '01a'.
	var createdType, updatedBy string
	var updatedAt int64
	require.NoError(t, db.QueryRow(sconn,
		"SELECT typeof(created_at), updated_at, updated_by FROM edges WHERE type='blocks'",
		func(stmt *sqlite.Stmt) error {
			createdType = stmt.ColumnText(0)
			updatedAt = stmt.ColumnInt64(1)
			updatedBy = stmt.ColumnText(2)
			return nil
		}))
	assert.Equal(t, "integer", createdType, "002 converted edges.created_at to INTEGER")
	assert.Equal(t, int64(1500), updatedAt, "updated_at preserved through the forward migration")
	assert.Equal(t, "01actor-a", updatedBy, "updated_by preserved through the forward migration")
}

func TestEnginePullRefusesNewerSchema(t *testing.T) {
	remote := setupBareRemote(t)
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.jsonl":     nil,
		"properties.jsonl": nil,
		"edges.jsonl":      nil,
		"meta.json":         []byte(`{"schema_version":99}` + "\n"),
	})

	gitDir := filepath.Join(t.TempDir(), "engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{})
	require.NoError(t, err)

	_, err = eng.Pull(context.Background())
	assert.ErrorIs(t, err, ErrSchemaTooNew)
	assert.Contains(t, err.Error(), "upgrade", "refusal must guide the user to upgrade")
}

func TestEnginePullRefusesSubBaselineSchema(t *testing.T) {
	// A remote stamped below the earliest embedded migration (or with an unstamped
	// meta.json, which decodes schema_version to 0) has no schema to migrate
	// forward into. Pull must refuse with an actionable message rather than open a
	// table-less snapshot and fail deep inside Import with "no such table".
	remote := setupBareRemote(t)
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.jsonl":     []byte(`{"id":"01pre","title":"pre-baseline","status":"open","created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","updated_by":"01actor"}` + "\n"),
		"properties.jsonl": nil,
		"edges.jsonl":      nil,
		"meta.json":         []byte(`{"schema_version":0}` + "\n"),
	})

	gitDir := filepath.Join(t.TempDir(), "engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{})
	require.NoError(t, err)

	_, err = eng.Pull(context.Background())
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "no such table", "must not leak the raw import failure")
	assert.Contains(t, err.Error(), "upgrade with an older binary first", "refusal must explain how to recover")
}

func TestEnginePullToleratesMissingOptionalFiles(t *testing.T) {
	// A current-version snapshot that entirely omits the optional wire files
	// (facets.jsonl, comments.jsonl) and carries empty properties/edges still
	// imports cleanly. Guards the optional-file tolerance in Pull, which the
	// version-refusal rewrite would otherwise leave untested. Uses the live
	// schema version so it tracks the enum import actually accepts.
	remote := setupBareRemote(t)
	meta := fmt.Appendf(nil, `{"schema_version":%d}`+"\n", currentSchemaVersion(t))
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.jsonl":     []byte(`{"id":"01okA","title":"v4 thing","status":"planned","outcome":"ship","created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","updated_by":"01actor"}` + "\n"),
		"properties.jsonl": nil,
		"edges.jsonl":      nil,
		// facets.jsonl and comments.jsonl omitted from the tree entirely.
		"meta.json": meta,
	})

	gitDir := filepath.Join(t.TempDir(), "engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{})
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
	assert.Equal(t, 0, countRows(t, conn, "comments"), "omitted comments.jsonl -> no comment rows")
}

func TestEnginePullImportsPre015CommentScope(t *testing.T) {
	ctx := context.Background()
	// Build a v14 dump: at schema 14 the comments table still has a scope column
	// (a JSON array, dropped by 015), and a v14 binary emitted it on the wire as a
	// raw JSON array. Re-importing that wire must succeed, then forward-migration
	// 015 drops the column. Regression for the comments.scope rawJSONCols stopgap.
	v14Path := filepath.Join(t.TempDir(), "v14.db")
	v14, err := db.OpenAtVersion(v14Path, 14)
	require.NoError(t, err)
	conn, err := v14.Conn(ctx)
	require.NoError(t, err)
	require.NoError(t, db.Exec(conn, "INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES ('01a','A','','observed',1000,1500,'01actor-a')"))
	files, err := Export(ctx, v14, nil)
	require.NoError(t, err)
	v14.Put(conn)
	require.NoError(t, v14.Close())
	require.Contains(t, string(files.Meta), `"schema_version": 14`, "dump is stamped at the v14 wire version")

	// Hand-author comments.jsonl with scope as a RAW JSON ARRAY — not via Export.
	// Export and Import share rawJSONCols, so an Export-built fixture would
	// round-trip even with the entry removed and mask the regression. Pinning the
	// raw-array wire is what makes this test fail when comments.scope is absent.
	comments := []byte(`{"id":"01cmt","thing_id":"01a","body":"homed comment","scope":["git:github.com/michaeldwan/things"],"created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","updated_by":"01actor-a"}` + "\n")

	remote := setupBareRemote(t)
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.jsonl":     files.Things,
		"properties.jsonl": files.Properties,
		"edges.jsonl":      files.Edges,
		"comments.jsonl":   comments,
		"facets.jsonl":     files.Facets,
		"meta.json":         files.Meta,
	})

	gitDir := filepath.Join(t.TempDir(), "pre015-engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{})
	require.NoError(t, err)

	snap, err := eng.Pull(ctx)
	require.NoError(t, err, "pull imports a pre-015 comments.scope array and forward-migrates it")
	require.NotNil(t, snap)

	snapDB, err := db.Open(snap.Path)
	require.NoError(t, err)
	defer snapDB.Close()
	sconn, err := snapDB.Conn(ctx)
	require.NoError(t, err)
	defer snapDB.Put(sconn)

	ver, err := db.DatabaseSchemaVersion(sconn)
	require.NoError(t, err)
	assert.Equal(t, db.TargetSchemaVersion(), ver, "snapshot forward-migrated to the local schema version")

	assert.Equal(t, 1, countRows(t, sconn, "comments"), "homed comment survives the forward migration")
	var hasScope bool
	require.NoError(t, db.QueryRow(sconn,
		"SELECT COUNT(*) FROM pragma_table_info('comments') WHERE name = 'scope'",
		func(stmt *sqlite.Stmt) error {
			hasScope = stmt.ColumnInt(0) > 0
			return nil
		}))
	assert.False(t, hasScope, "015 dropped comments.scope")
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

// TestEnginePullImportsLegacyNdjsonSnapshot proves a remote that still carries
// .ndjson filenames (pre-rename) imports correctly via the .jsonl-first/.ndjson-
// fallback reader.
func TestEnginePullImportsLegacyNdjsonSnapshot(t *testing.T) {
	ctx := context.Background()
	local := openTestDB(t, "legacy-local.db")
	populate(t, local)
	files, err := Export(ctx, local, nil)
	require.NoError(t, err)

	remote := setupBareRemote(t)
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.ndjson":     files.Things,
		"properties.ndjson": files.Properties,
		"edges.ndjson":      files.Edges,
		"comments.ndjson":   files.Comments,
		"facets.ndjson":     files.Facets,
		"meta.json":         files.Meta,
	})

	gitDir := filepath.Join(t.TempDir(), "legacy-engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{})
	require.NoError(t, err)

	snap, err := eng.Pull(ctx)
	require.NoError(t, err, "pull must import a legacy .ndjson snapshot")
	require.NotNil(t, snap)

	snapDB, err := db.Open(snap.Path)
	require.NoError(t, err)
	defer snapDB.Close()
	conn, err := snapDB.Conn(ctx)
	require.NoError(t, err)
	defer snapDB.Put(conn)

	assert.Equal(t, 2, countRows(t, conn, "things"), "things imported from legacy .ndjson")
	assert.Equal(t, 2, countRows(t, conn, "properties"), "properties imported from legacy .ndjson")
	assert.Equal(t, 1, countRows(t, conn, "edges"), "edges imported from legacy .ndjson")
}

// TestEnginePushReplacesLegacyNdjsonWithJsonl proves that after pulling a legacy
// .ndjson snapshot and pushing back, the remote tree contains only .jsonl files
// and no stale .ndjson entries.
func TestEnginePushReplacesLegacyNdjsonWithJsonl(t *testing.T) {
	ctx := context.Background()
	local := openTestDB(t, "transition-local.db")
	populate(t, local)
	files, err := Export(ctx, local, nil)
	require.NoError(t, err)

	remote := setupBareRemote(t)
	writeSyntheticCommit(t, remote, map[string][]byte{
		"things.ndjson":     files.Things,
		"properties.ndjson": files.Properties,
		"edges.ndjson":      files.Edges,
		"comments.ndjson":   files.Comments,
		"facets.ndjson":     files.Facets,
		"meta.json":         files.Meta,
	})

	gitDir := filepath.Join(t.TempDir(), "transition-engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{})
	require.NoError(t, err)

	_, err = eng.Pull(ctx)
	require.NoError(t, err)

	localPath := filepath.Join(t.TempDir(), "transition-local-push.db")
	ldb, err := db.Open(localPath)
	require.NoError(t, err)
	populate(t, ldb)
	ldb.Close()

	require.NoError(t, eng.Push(ctx, engineSnap(localPath)))

	// Verify the latest tree has .jsonl files and no .ndjson files.
	out, err := exec.Command("git", "-C", remote, "ls-tree", "-r", "--name-only", "HEAD").CombinedOutput()
	require.NoErrorf(t, err, "ls-tree: %s", out)
	treeFiles := strings.Split(strings.TrimSpace(string(out)), "\n")
	for _, f := range treeFiles {
		assert.NotContains(t, f, ".ndjson", "stale .ndjson file must not remain in tree after push: %s", f)
	}
	var hasThingsJSONL bool
	for _, f := range treeFiles {
		if f == "things.jsonl" {
			hasThingsJSONL = true
			break
		}
	}
	assert.True(t, hasThingsJSONL, "tree must contain things.jsonl after push")
}

// operandInjectionGuard is git's message when the `--` separator forces a
// leading-`-` value to be treated as an operand: git refuses to use it as a
// repository path. Its presence proves the value reached git as an operand, not
// a flag — the discriminator these teeth tests turn on.
//
// The usage text is NOT a usable discriminator: with GIT_DIR set and stdout not
// a terminal (the exec environment here), `git <cmd> -h` writes usage to stdout
// and leaves stderr empty, and the plumbing helpers embed only stderr in the
// returned error. So the error never carries "usage" either way. "strange
// pathname" only appears when `--` did its job, and is independent of ambient
// remotes or cwd (git blocks the operand before touching the network).
const operandInjectionGuard = "strange pathname"

// TestCheckRemoteDashSeparatorHasTeeth proves the `--` separator in
// CheckRemote's `git ls-remote -- <url>` invocation: a URL beginning with `-`
// reaches git as an operand (repository), not a flag. `git ls-remote -h` parses
// `-h` as the help flag; `git ls-remote -- -h` treats `-h` as a repository name
// and hits git's operand-injection guard (`strange pathname '-h' blocked`).
// Drop the separator and this test fails.
func TestCheckRemoteDashSeparatorHasTeeth(t *testing.T) {
	err := CheckRemote("-h")
	require.Error(t, err, "a -h URL must reach git as an operand and fail, not be parsed as a flag")
	assert.Contains(t, strings.ToLower(err.Error()), operandInjectionGuard,
		"the -- separator must force -h to git as an operand; got %q", err.Error())
}

// TestPullFetchDashSeparatorHasTeeth proves the `--` separator in Engine.Pull's
// `git fetch -- <url> <branch>` invocation, mirroring the CheckRemote teeth
// test. A remote URL beginning with `-` reaches git as an operand, not a flag:
// `git fetch -h` parses `-h` as the help flag, whereas `git fetch -- -h main`
// treats `-h` as a repository name and hits the operand-injection guard. Drop
// the separator and this test fails.
func TestPullFetchDashSeparatorHasTeeth(t *testing.T) {
	gitDir := filepath.Join(t.TempDir(), "teeth-engine.git")
	eng, err := New(Config{Remote: "-h", Branch: "main", GitDir: gitDir}, State{})
	require.NoError(t, err)

	_, err = eng.Pull(context.Background())
	require.Error(t, err, "a -h remote URL must reach git fetch as an operand and fail, not be parsed as a flag")
	assert.Contains(t, strings.ToLower(err.Error()), operandInjectionGuard,
		"the -- separator must force -h to git fetch as an operand; got %q", err.Error())
}
