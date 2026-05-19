package git

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/sync/engine"
)

func setupBareRemote(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	remote := filepath.Join(dir, "remote.git")
	if out, err := exec.Command("git", "init", "--bare", remote).CombinedOutput(); err != nil {
		t.Fatalf("git init bare: %v: %s", err, out)
	}
	return remote
}

// makeEngine builds an Engine plus a fresh local DB, against a bare remote.
func makeEngine(t *testing.T, name string) (*Engine, *db.DB, string) {
	t.Helper()
	remote := setupBareRemote(t)
	gitDir := filepath.Join(t.TempDir(), name+"-engine.git")
	eng, err := New(Config{Remote: remote, Branch: "main", GitDir: gitDir}, State{}, "01actor-"+name)
	if err != nil {
		t.Fatalf("New engine: %v", err)
	}
	localPath := filepath.Join(t.TempDir(), name+"-local.db")
	local, err := db.Open(localPath)
	if err != nil {
		t.Fatalf("open local: %v", err)
	}
	t.Cleanup(func() { local.Close() })
	populate(t, local)
	return eng, local, localPath
}

func TestEnginePullFromEmptyRemoteReturnsEmptySnapshot(t *testing.T) {
	eng, _, _ := makeEngine(t, "a")
	snap, err := eng.Pull(context.Background())
	if err != nil {
		t.Fatalf("Pull empty: %v", err)
	}
	if snap == nil || snap.Path == "" {
		t.Fatalf("snap = %v, want non-nil with path", snap)
	}
}

func TestEnginePushThenPullRoundTrip(t *testing.T) {
	eng, local, localPath := makeEngine(t, "b")

	// Push local DB.
	if err := eng.Push(context.Background(), engineSnap(localPath)); err != nil {
		t.Fatalf("Push: %v", err)
	}

	// Pull into a fresh engine pointed at the same remote.
	gitDir2 := filepath.Join(t.TempDir(), "b2-engine.git")
	eng2, err := New(Config{Remote: eng.cfg.Remote, Branch: "main", GitDir: gitDir2}, State{}, "01actor-b2")
	if err != nil {
		t.Fatal(err)
	}
	snap, err := eng2.Pull(context.Background())
	if err != nil {
		t.Fatalf("Pull: %v", err)
	}
	if snap == nil {
		t.Fatalf("snap nil")
	}
	// Compare exported NDJSON of local vs snapshot — must match byte-for-byte.
	fa, err := Export(context.Background(), local, "01actor-b", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatal(err)
	}
	snapDB, err := db.Open(snap.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer snapDB.Close()
	fb, err := Export(context.Background(), snapDB, "01actor-b", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatal(err)
	}
	if string(fa.Things) != string(fb.Things) {
		t.Errorf("things differ:\n%s\n---\n%s", fa.Things, fb.Things)
	}
	if string(fa.Properties) != string(fb.Properties) {
		t.Errorf("properties differ")
	}
	if string(fa.Edges) != string(fb.Edges) {
		t.Errorf("edges differ")
	}
	if string(fa.Changes) != string(fb.Changes) {
		t.Errorf("changes differ:\n%s\n---\n%s", fa.Changes, fb.Changes)
	}
	if string(fa.Facets) != string(fb.Facets) {
		t.Errorf("facets differ:\n%s\n---\n%s", fa.Facets, fb.Facets)
	}
}

func TestEnginePushIdempotent(t *testing.T) {
	eng, _, localPath := makeEngine(t, "c")
	ctx := context.Background()
	if err := eng.Push(ctx, engineSnap(localPath)); err != nil {
		t.Fatalf("Push 1: %v", err)
	}
	before := eng.state.LastCommit
	// Second push of identical content short-circuits via tree-equality check.
	if err := eng.Push(ctx, engineSnap(localPath)); err != nil {
		t.Fatalf("Push 2: %v", err)
	}
	if eng.state.LastCommit != before {
		t.Errorf("LastCommit changed on no-op push: %s -> %s", before, eng.state.LastCommit)
	}
}

func TestEnginePushRejectsNonFastForward(t *testing.T) {
	// Two engines sharing one remote. A pushes genesis. B, having never
	// pulled, tries to push a parentless commit -> non-ff rejection.
	remote := setupBareRemote(t)
	gitA := filepath.Join(t.TempDir(), "a.git")
	gitB := filepath.Join(t.TempDir(), "b.git")
	engA, err := New(Config{Remote: remote, Branch: "main", GitDir: gitA}, State{}, "01actor-a")
	if err != nil {
		t.Fatal(err)
	}
	engB, err := New(Config{Remote: remote, Branch: "main", GitDir: gitB}, State{}, "01actor-b")
	if err != nil {
		t.Fatal(err)
	}
	pathA := filepath.Join(t.TempDir(), "a.db")
	pathB := filepath.Join(t.TempDir(), "b.db")
	dbA, _ := db.Open(pathA)
	defer dbA.Close()
	dbB, _ := db.Open(pathB)
	defer dbB.Close()
	populate(t, dbA)
	populate(t, dbB)

	ctx := context.Background()
	if err := engA.Push(ctx, engineSnap(pathA)); err != nil {
		t.Fatalf("Push A: %v", err)
	}
	err = engB.Push(ctx, engineSnap(pathB))
	if !IsPushRejected(err) {
		t.Fatalf("expected PushRejectedError, got %v (errors.As: %v)", err, errors.As(err, new(*PushRejectedError)))
	}

	// After B Pulls, its LastCommit advances and a subsequent Push chains on
	// A's commit and succeeds. Mutate B's DB so the tree differs.
	if _, err := engB.Pull(ctx); err != nil {
		t.Fatalf("Pull B: %v", err)
	}
	conn, _ := dbB.Conn(ctx)
	db.Exec(conn, "UPDATE things SET updated_at = 9999 WHERE id = '01a'")
	dbB.Put(conn)
	if err := engB.Push(ctx, engineSnap(pathB)); err != nil {
		t.Fatalf("Push B retry: %v", err)
	}

	// Remote history should have two commits, parent-linked.
	parent, err := runGitOut(gitB, "rev-parse", engB.state.LastCommit+"^")
	if err != nil {
		t.Fatalf("rev-parse parent: %v", err)
	}
	if got := strings.TrimSpace(parent); got != engA.state.LastCommit {
		t.Fatalf("expected B's commit to be parented on A's commit; got parent %s, want %s", got, engA.state.LastCommit)
	}
}

func TestEnginePushChainsHistory(t *testing.T) {
	// Same engine pushing twice produces a 2-commit chain on the remote, no
	// force, no orphan roots.
	eng, local, localPath := makeEngine(t, "chain")
	ctx := context.Background()
	if err := eng.Push(ctx, engineSnap(localPath)); err != nil {
		t.Fatalf("Push 1: %v", err)
	}
	first := eng.state.LastCommit

	// Mutate so the second push isn't a no-op.
	conn, _ := local.Conn(ctx)
	db.Exec(conn, "UPDATE things SET updated_at = 9999 WHERE id = '01a'")
	local.Put(conn)

	if err := eng.Push(ctx, engineSnap(localPath)); err != nil {
		t.Fatalf("Push 2: %v", err)
	}
	second := eng.state.LastCommit
	if first == second {
		t.Fatalf("expected second push to advance LastCommit")
	}
	parent, err := runGitOut(eng.cfg.GitDir, "rev-parse", second+"^")
	if err != nil {
		t.Fatalf("rev-parse parent: %v", err)
	}
	if got := strings.TrimSpace(parent); got != first {
		t.Fatalf("parent of second commit = %s, want first %s", got, first)
	}
}

func engineSnap(path string) *engine.Snapshot {
	return &engine.Snapshot{Path: path}
}
