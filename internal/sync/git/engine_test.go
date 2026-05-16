package git

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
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

func TestEnginePushRejectsOnLeaseFailure(t *testing.T) {
	// Two engines sharing one remote. eng1 pushes, eng2 pushes without ever
	// pulling -> --force-with-lease anchor is empty, so first push succeeds,
	// then eng1 tries to push again after eng2 has overwritten -> lease fails.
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
	// engA now has LastCommit set. engB (no LastCommit -> --force) overwrites.
	if err := engB.Push(ctx, engineSnap(pathB)); err != nil {
		t.Fatalf("Push B: %v", err)
	}
	// engA tries again with stale LastCommit; remote has B's commit -> lease fails.
	// Modify A's DB so the tree changes (otherwise push short-circuits).
	conn, _ := dbA.Conn(ctx)
	db.Exec(conn, "UPDATE things SET updated_at = 9999 WHERE id = '01a'")
	dbA.Put(conn)
	err = engA.Push(ctx, engineSnap(pathA))
	if !IsPushRejected(err) {
		t.Fatalf("expected PushRejectedError, got %v (errors.As: %v)", err, errors.As(err, new(*PushRejectedError)))
	}
}

func engineSnap(path string) *engine.Snapshot {
	return &engine.Snapshot{Path: path}
}
