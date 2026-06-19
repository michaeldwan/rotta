package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/sync/config"
	"github.com/michaeldwan/things/internal/sync/engine"
	gitengine "github.com/michaeldwan/things/internal/sync/git"
	"github.com/michaeldwan/things/internal/sync/state"
)

type SyncCmd struct {
	Setup  SyncSetupCmd  `cmd:"" help:"Configure a sync remote and seed initial state."`
	Status SyncStatusCmd `cmd:"" help:"Show sync configuration and last-sync info."`
	Run    SyncRunCmd    `cmd:"" default:"withargs" help:"Sync the local DB against the configured backend."`
}

type SyncSetupCmd struct {
	URL    string `arg:"" help:"Git URL of the sync remote (ssh, https, or file://...)."`
	Branch string `help:"Branch used as the sync transport." default:"main"`
	Force  bool   `help:"Overwrite an existing config.toml."`
}

type SyncStatusCmd struct{}
type SyncRunCmd struct{}

// pushSummary is the JSON shape emitted for the `pushed` block: commit/parent
// SHAs plus the push-direction classifier summary. Embeds SyncStats so the
// field tags stay the single source of truth.
type pushSummary struct {
	Commit string `json:"commit"`
	Parent string `json:"parent"`
	db.SyncStats
}

// syncEnv bundles the per-install paths used by every sync sub-command.
type syncEnv struct {
	configDir string
	cfg       *config.Config
	st        *state.State
}

func loadSyncEnv() (*syncEnv, error) {
	dir, err := state.ConfigDir()
	if err != nil {
		return nil, err
	}
	cfg, err := config.Load(dir)
	if err != nil {
		return nil, err
	}
	st, err := state.Load(dir)
	if err != nil {
		return nil, err
	}
	return &syncEnv{configDir: dir, cfg: cfg, st: st}, nil
}

func (c *SyncSetupCmd) Run(ctx context.Context) error {
	dir, err := state.ConfigDir()
	if err != nil {
		return err
	}
	cfgPath := filepath.Join(dir, config.FileName)
	if _, err := os.Stat(cfgPath); err == nil && !c.Force {
		return fmt.Errorf("sync setup: %s already exists (pass --force to overwrite)", cfgPath)
	}

	// Reachability test, routed through the canonical sync/git plumbing.
	if err := gitengine.CheckRemote(c.URL); err != nil {
		return fmt.Errorf("sync setup: %w", err)
	}

	st, err := state.Load(dir)
	if errors.Is(err, state.ErrNoState) {
		st = &state.State{}
	} else if err != nil {
		return fmt.Errorf("sync setup: load state: %w", err)
	}
	if st.ActorID == "" {
		st.ActorID = state.NewActorID()
	}
	if st.Backends == nil {
		st.Backends = map[string]state.Backend{}
	}
	st.Backends["default"] = state.Backend{}
	if err := st.Save(dir); err != nil {
		return fmt.Errorf("sync setup: save state: %w", err)
	}

	cfg := &config.Config{Backend: "git", Remote: c.URL, Branch: c.Branch}
	if err := cfg.Save(dir); err != nil {
		return fmt.Errorf("sync setup: save config: %w", err)
	}

	// Run an initial sync. With an empty remote this is a seeding push; with
	// a populated remote it's a pull+merge into local. Either way: identical
	// path on every subsequent sync.
	if err := runSync(ctx, dir, cfg, st); err != nil {
		return fmt.Errorf("sync setup: initial sync: %w", err)
	}

	emitJSON(map[string]any{
		"setup":    "ok",
		"remote":   cfg.Remote,
		"branch":   cfg.Branch,
		"actor_id": st.ActorID,
		"config":   cfgPath,
		"state":    filepath.Join(dir, "sync-state.json"),
	})
	return nil
}

func (c *SyncRunCmd) Run(ctx context.Context) error {
	env, err := loadSyncEnv()
	if err != nil {
		return err
	}
	return runSync(ctx, env.configDir, env.cfg, env.st)
}

// syncDBPath resolves the local DB the sync engine operates on: $THINGS_DB if
// set, else <configDir>/things.db. Matches the CLI's default --db resolution
// (main.go defaultDBPath / the THINGS_DB env tag).
func syncDBPath(dir string) string {
	if p := os.Getenv("THINGS_DB"); p != "" {
		return p
	}
	return filepath.Join(dir, "things.db")
}

func (c *SyncStatusCmd) Run(ctx context.Context) error {
	env, err := loadSyncEnv()
	if err != nil {
		return err
	}
	be := env.st.Backends["default"]
	var es gitengine.State
	if len(be.EngineState) > 0 {
		_ = json.Unmarshal(be.EngineState, &es)
	}
	emitJSON(map[string]any{
		"remote":         env.cfg.Remote,
		"branch":         env.cfg.Branch,
		"actor_id":       env.st.ActorID,
		"last_synced_at": be.LastSyncedAt,
		"last_commit":    es.LastCommit,
	})
	return nil
}

// runSync is the shared pull+merge+push path used by both setup's initial
// sync and the bare `things sync` command.
func runSync(ctx context.Context, dir string, cfg *config.Config, st *state.State) error {
	lock, err := state.AcquireSyncLock(dir)
	if err != nil {
		return err
	}
	defer lock.Release()

	be := st.Backends["default"]
	var es gitengine.State
	if len(be.EngineState) > 0 {
		_ = json.Unmarshal(be.EngineState, &es)
	}

	gitDir := filepath.Join(dir, "sync.git")
	eng, err := gitengine.New(gitengine.Config{Remote: cfg.Remote, Branch: cfg.Branch, GitDir: gitDir}, es, st.ActorID)
	if err != nil {
		return err
	}

	dbPath := syncDBPath(dir)
	local, err := db.Open(dbPath)
	if err != nil {
		return fmt.Errorf("sync: open local db: %w", err)
	}
	defer local.Close()

	// Snapshot dirs from each pull are cleaned up at function exit, not per
	// cycle: parentSnapPath (a pulled snapshot) must survive until the
	// post-push change accounting below.
	var snapDirs []string
	defer func() {
		for _, d := range snapDirs {
			os.RemoveAll(d)
		}
	}()

	// syncCycle runs one pull → merge → push. It returns the merge stats, the
	// snapshot path the push was based on, and the engine commit before the
	// push (its parent). engine.Pull mutates state.LastCommit to the freshly
	// fetched commit, so prePushCommit is read after the pull. A push-rejected
	// error means a third writer raced us; the caller runs one more cycle,
	// which re-pulls onto the winner and re-merges before pushing again.
	syncCycle := func() (db.SyncStats, string, string, error) {
		snap, err := eng.Pull(ctx)
		if err != nil {
			return db.SyncStats{}, "", "", fmt.Errorf("pull: %w", err)
		}
		snapDirs = append(snapDirs, filepath.Dir(snap.Path))
		stats, err := db.Merge(ctx, local, snap.Path, st.ActorID)
		if err != nil {
			return db.SyncStats{}, snap.Path, "", fmt.Errorf("merge: %w", err)
		}
		preCommit := eng.State().LastCommit
		return stats, snap.Path, preCommit, eng.Push(ctx, &engine.Snapshot{Path: dbPath})
	}

	// "pulled" in the output reflects the first pull; a retry's merge stats are
	// not re-reported.
	mergeStats, parentSnapPath, prePushCommit, err := syncCycle()
	if gitengine.IsPushRejected(err) {
		_, parentSnapPath, prePushCommit, err = syncCycle()
	}
	if err != nil {
		return fmt.Errorf("sync: %w", err)
	}

	// Persist updated state.
	finalES := eng.State()
	finalESBytes, _ := json.Marshal(finalES)
	now := db.FormatMS(time.Now().UnixMilli())
	st.Backends["default"] = state.Backend{LastSyncedAt: now, EngineState: finalESBytes}
	if err := st.Save(dir); err != nil {
		return fmt.Errorf("sync: save state: %w", err)
	}

	out := map[string]any{
		"sync":           "ok",
		"last_synced_at": now,
		"last_commit":    finalES.LastCommit,
		"pulled":         mergeStats,
		"pushed":         nil,
	}
	if finalES.LastCommit != prePushCommit {
		pushed, err := db.PushStats(ctx, local, parentSnapPath)
		if err != nil {
			return fmt.Errorf("sync: push stats: %w", err)
		}
		out["pushed"] = pushSummary{
			Commit:    finalES.LastCommit,
			Parent:    prePushCommit,
			SyncStats: pushed,
		}
	}
	emitJSON(out)
	return nil
}

func emitJSON(v any) {
	_ = json.NewEncoder(os.Stdout).Encode(v)
}
