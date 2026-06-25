package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/sync/config"
	gitengine "github.com/michaeldwan/things/internal/sync/git"
)

// rejection builds a non-fast-forward push rejection, the error a third writer's
// concurrent push produces. gitengine.IsPushRejected must classify it as
// retryable; any other error falls through to the terminal "sync: ..." path.
func rejection() error {
	return &gitengine.PushRejectedError{
		Remote:           "file:///remote.git",
		Branch:           "main",
		LocalCommit:      "local",
		ExpectedRemote:   "expected",
		UnderlyingErrMsg: "non-fast-forward",
	}
}

// TestSyncWithRetryRecoversFromOneRejection covers the caller-side one-shot
// retry: a first cycle whose push is rejected, then a second cycle that pushes
// clean. The retry's push target (SnapPath/PrePushCommit) is carried forward
// while the first pull's merge stats stay reported.
func TestSyncWithRetryRecoversFromOneRejection(t *testing.T) {
	// Distinct, non-zero Stats on each cycle so the carry-forward split is
	// observable: res.Stats must stay the first cycle's (reported as "pulled"),
	// while SnapPath/PrePushCommit advance to the retry's push target.
	firstStats := db.SyncStats{Things: db.KindCounts{Added: 1}}
	retryStats := db.SyncStats{Things: db.KindCounts{Added: 9}}
	calls := 0
	res, err := syncWithRetry(func() (syncResult, error) {
		calls++
		switch calls {
		case 1:
			// First cycle: pull+merge succeed, push is rejected by the race.
			return syncResult{
				Stats:         firstStats,
				SnapPath:      "/first/snap.db",
				PrePushCommit: "first-parent",
			}, rejection()
		default:
			// Retry: re-pull onto the winner, re-merge, push clean.
			return syncResult{
				Stats:         retryStats,
				SnapPath:      "/retry/snap.db",
				PrePushCommit: "retry-parent",
			}, nil
		}
	})
	require.NoError(t, err)
	assert.Equal(t, 2, calls, "rejection must trigger exactly one more cycle")
	assert.Equal(t, firstStats, res.Stats, "first pull's merge stats stay reported, not the retry's")
	assert.Equal(t, "/retry/snap.db", res.SnapPath, "retry's push target is carried forward")
	assert.Equal(t, "retry-parent", res.PrePushCommit, "retry's parent is carried forward")
}

// TestSyncWithRetryDoubleRejectionFails covers the second-rejection case: the
// retry is also rejected, so the rejection surfaces to the caller (which wraps
// it as the terminal "sync: ..." error). The cycle runs exactly twice — no
// unbounded retry loop.
func TestSyncWithRetryDoubleRejectionFails(t *testing.T) {
	calls := 0
	_, err := syncWithRetry(func() (syncResult, error) {
		calls++
		return syncResult{}, rejection()
	})
	require.Error(t, err)
	assert.True(t, gitengine.IsPushRejected(err), "a double rejection surfaces the rejection, got %v", err)
	assert.Equal(t, 2, calls, "retry is one-shot: at most two cycles")
}

// TestSyncWithRetryPropagatesNonRejectionError covers the path where the first
// cycle fails for a reason other than a push rejection (e.g. a pull or merge
// error): no retry, the error surfaces immediately.
func TestSyncWithRetryPropagatesNonRejectionError(t *testing.T) {
	boom := errors.New("merge: disk full")
	calls := 0
	_, err := syncWithRetry(func() (syncResult, error) {
		calls++
		return syncResult{}, boom
	})
	require.ErrorIs(t, err, boom)
	assert.Equal(t, 1, calls, "a non-rejection error must not trigger a retry")
}

// TestFindRemote covers the `sync run --remote <name>` lookup: a match returns
// the remote, a miss returns ok=false so the caller can error out.
func TestFindRemote(t *testing.T) {
	cfg := &config.Config{Remotes: []config.Remote{
		{Name: "default", Remote: "url-a", Branch: "main"},
		{Name: "work-project", Remote: "url-b", Branch: "main"},
	}}

	r, ok := findRemote(cfg, "work-project")
	require.True(t, ok)
	assert.Equal(t, "url-b", r.Remote)

	_, ok = findRemote(cfg, "nope")
	assert.False(t, ok, "an unknown remote name must not match")
}

// TestMigrateLegacyBareRepo covers the one-time sync.git → sync-default.git
// rename: it runs only when the legacy repo exists and the new path does not,
// and is a silent no-op in every other case.
func TestMigrateLegacyBareRepo(t *testing.T) {
	t.Run("renames legacy when default absent", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.Mkdir(filepath.Join(dir, "sync.git"), 0o755))

		require.NoError(t, migrateLegacyBareRepo(dir))
		assert.NoDirExists(t, filepath.Join(dir, "sync.git"))
		assert.DirExists(t, filepath.Join(dir, "sync-default.git"))
	})

	t.Run("no-op when default already exists", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.Mkdir(filepath.Join(dir, "sync.git"), 0o755))
		require.NoError(t, os.Mkdir(filepath.Join(dir, "sync-default.git"), 0o755))

		require.NoError(t, migrateLegacyBareRepo(dir))
		assert.DirExists(t, filepath.Join(dir, "sync.git"), "legacy repo is left untouched when default exists")
		assert.DirExists(t, filepath.Join(dir, "sync-default.git"))
	})

	t.Run("no-op when no legacy repo", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, migrateLegacyBareRepo(dir))
		assert.NoDirExists(t, filepath.Join(dir, "sync-default.git"))
	})
}
