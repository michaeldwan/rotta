package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/storage"
	"github.com/michaeldwan/things/internal/sync/config"
	gitengine "github.com/michaeldwan/things/internal/sync/git"
	"github.com/michaeldwan/things/internal/sync/state"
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

// TestLoadSyncEnvHealsMissingState covers the self-heal path: config.json
// exists but sync-state.json does not (a hand-copied config, a new machine, or
// a deleted state file). loadSyncEnv must recreate derived state instead of
// propagating state.ErrNoState, and persist it so the derived actor_id is
// stable across runs.
func TestLoadSyncEnvHealsMissingState(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	dir := filepath.Join(root, "things")
	require.NoError(t, os.MkdirAll(dir, 0o755), "mkdir config dir")
	store, err := storage.Resolve(storage.Options{Release: true})
	require.NoError(t, err)

	// A config exists...
	cfg := &config.Config{Remotes: []config.Remote{
		{Name: "default", Remote: "file:///remote.git", Branch: "main"},
	}}
	require.NoError(t, cfg.Save(store.SyncConfigPath()), "save config")

	// ...but sync-state.json does not.
	_, err = state.Load(store.SyncStatePath())
	require.ErrorIs(t, err, state.ErrNoState, "precondition: no state file")
	env, err := loadSyncEnv(store)
	require.NoError(t, err, "loadSyncEnv must recover from missing state")
	require.NotNil(t, env.st)
	assert.Equal(t, state.DeriveActorID(), env.st.ActorID, "healed state carries the derived actor_id")
	assert.NotNil(t, env.st.Backends, "healed state has an initialized backends map")

	// The healed state was persisted with that same actor_id — an unsaved
	// bootstrap would re-derive/re-mint on the next run.
	got, err := state.Load(store.SyncStatePath())
	require.NoError(t, err, "healed state must be written to disk")
	assert.Equal(t, env.st.ActorID, got.ActorID, "persisted actor_id matches the healed one")
}

// TestSyncSetupRejectsInvalidRemoteWithoutWriting covers the entry-point
// validation: an invalid --name, an empty --filters scope, or a disallowed
// transport (a remote-helper URL) is rejected before SyncSetupCmd.Run writes
// config.json or creates a bare repo. Without this check a bad name would
// marshal into config.json and brick every later config.Load, and an ext:: URL
// would reach gitengine.CheckRemote and run an arbitrary command. The reject
// happens before gitengine.CheckRemote, so no network is touched either.
func TestSyncSetupRejectsInvalidRemoteWithoutWriting(t *testing.T) {
	cases := []struct {
		desc string
		cmd  *SyncSetupCmd
		want string
	}{
		{
			desc: "invalid name",
			cmd:  &SyncSetupCmd{URL: "file:///remote.git", Branch: "main", Name: "bad name"},
			want: "invalid",
		},
		{
			desc: "empty filter scope",
			cmd:  &SyncSetupCmd{URL: "file:///remote.git", Branch: "main", Name: "default", Filters: []string{""}},
			want: "filter has no recognized match type",
		},
		{
			desc: "remote-helper transport",
			cmd:  &SyncSetupCmd{URL: "ext::sh -c evil", Branch: "main", Name: "default"},
			want: "remote-helper",
		},
	}
	for _, tc := range cases {
		t.Run(tc.desc, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("XDG_CONFIG_HOME", root)
			dir := filepath.Join(root, "things")

			store, err := storage.Resolve(storage.Options{Release: true})
			require.NoError(t, err)
			err = tc.cmd.Run(context.Background(), store)
			require.Error(t, err, "invalid input must be rejected")
			assert.Contains(t, err.Error(), tc.want)

			// Nothing was written. Every write path (config.Save, state.Save)
			// goes through syncfs.WriteAtomic, which MkdirAlls the config dir
			// first — so if the dir doesn't exist, neither config.json nor any
			// sync-*.git bare repo was created.
			assert.NoDirExists(t, dir, "reject must not create the config dir or anything under it")
		})
	}
}

// TestSyncSetupNameCollisionBeatsReachability proves the name-collision check
// runs before gitengine.CheckRemote: colliding a duplicate --name (no --force)
// against an UNREACHABLE URL must report the 'pass --force' collision message,
// not a network/CheckRemote error. Without the ordering the unreachable probe
// would fail first and mask the collision — a refactor reordering them would
// silently reintroduce the network round-trip this test forbids.
func TestSyncSetupNameCollisionBeatsReachability(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	dir := filepath.Join(root, "things")
	require.NoError(t, os.MkdirAll(dir, 0o755), "mkdir config dir")
	store, err := storage.Resolve(storage.Options{Release: true})
	require.NoError(t, err)

	// A config already holding a remote named "default".
	cfg := &config.Config{Remotes: []config.Remote{
		{Name: "default", Remote: "file:///remote.git", Branch: "main"},
	}}
	require.NoError(t, cfg.Save(store.SyncConfigPath()), "save config")

	// Re-run against the same name, no --force, pointed at an unreachable URL:
	// CheckRemote would error if it ran, so a network error here means the
	// collision check ran too late.
	cmd := &SyncSetupCmd{URL: "file:///nonexistent/unreachable.git", Branch: "main", Name: "default"}
	err = cmd.Run(context.Background(), store)
	require.Error(t, err, "colliding name without --force must error")
	assert.Contains(t, err.Error(), "pass --force", "collision message, not a network error")
	assert.Contains(t, err.Error(), "already exists")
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

// TestIndexOfRemoteCaseInsensitive pins the case-insensitive lookup: the name
// becomes the sync-<name>.git path, so on a case-insensitive filesystem "Work"
// and "work" are the same remote. Setup relies on this to overwrite (with
// --force) or reject rather than silently create a second config entry pointing
// at the first's bare repo.
func TestIndexOfRemoteCaseInsensitive(t *testing.T) {
	remotes := []config.Remote{
		{Name: "default", Remote: "url-a"},
		{Name: "Work", Remote: "url-b"},
	}
	assert.Equal(t, 1, indexOfRemote(remotes, "work"), "differing case must match the same remote")
	assert.Equal(t, 1, indexOfRemote(remotes, "WORK"), "match is fully case-insensitive")
	assert.Equal(t, 0, indexOfRemote(remotes, "default"), "exact case still matches")
	assert.Equal(t, -1, indexOfRemote(remotes, "other"), "an unrelated name does not match")
}
