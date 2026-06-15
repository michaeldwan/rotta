package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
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
type SyncRunCmd struct {
	ResetRemote bool `help:"Discard remote history and republish the local DB as a fresh root at the current wire version — the 'local is authoritative' recovery path. Skips pull/merge and force-pushes. Use to recover a remote left carrying a payload this binary won't pull."`
}

// pushSummary is the JSON shape emitted for the `pushed` block: commit/parent
// SHAs plus per-table delta counts. Embeds MergeStats so the field tags stay
// the single source of truth.
type pushSummary struct {
	Commit string `json:"commit"`
	Parent string `json:"parent"`
	db.MergeStats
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

	// Reachability test.
	if out, err := exec.Command("git", "ls-remote", c.URL).CombinedOutput(); err != nil {
		return fmt.Errorf("sync setup: git ls-remote %s failed: %w (%s)", c.URL, err, out)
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
	if c.ResetRemote {
		return runResetRemote(ctx, env.configDir, env.cfg, env.st)
	}
	return runSync(ctx, env.configDir, env.cfg, env.st)
}

// runResetRemote discards the remote's history and republishes the local DB as
// a fresh root at the current wire version — the "local is authoritative" reset
// path. It skips pull+merge entirely and force-pushes. See docs/sync.md
// ("Recovering a stuck remote").
func runResetRemote(ctx context.Context, dir string, cfg *config.Config, st *state.State) error {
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
	prev := es.LastCommit

	gitDir := filepath.Join(dir, "sync.git")
	eng, err := gitengine.New(gitengine.Config{Remote: cfg.Remote, Branch: cfg.Branch, GitDir: gitDir}, es, st.ActorID)
	if err != nil {
		return err
	}

	res, err := eng.ResetRemote(ctx, &engine.Snapshot{Path: syncDBPath(dir)})
	if err != nil {
		return fmt.Errorf("sync reset-remote: %w", err)
	}

	finalES := eng.State()
	finalESBytes, _ := json.Marshal(finalES)
	now := db.FormatMS(time.Now().UnixMilli())
	st.Backends["default"] = state.Backend{LastSyncedAt: now, EngineState: finalESBytes}
	if err := st.Save(dir); err != nil {
		return fmt.Errorf("sync reset-remote: save state: %w", err)
	}

	emitJSON(map[string]any{
		"sync":            "reset-remote",
		"remote":          cfg.Remote,
		"branch":          cfg.Branch,
		"previous_commit": prev,
		"commit":          res.Commit,
		"published": map[string]any{
			"things":     res.Things,
			"properties": res.Properties,
			"edges":      res.Edges,
			"comments":   res.Comments,
			"changes":    res.Changes,
			"facets":     res.Facets,
		},
		"last_synced_at": now,
	})
	return nil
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

	// Pull → merge into local.
	snap, err := eng.Pull(ctx)
	if err != nil {
		return fmt.Errorf("sync: pull: %w", err)
	}
	defer os.RemoveAll(filepath.Dir(snap.Path))

	dbPath := syncDBPath(dir)
	local, err := db.Open(dbPath)
	if err != nil {
		return fmt.Errorf("sync: open local db: %w", err)
	}
	defer local.Close()

	mergeStats, err := db.Merge(ctx, local, snap.Path, st.ActorID)
	if err != nil {
		return fmt.Errorf("sync: merge: %w", err)
	}

	prePushCommit := eng.State().LastCommit
	parentSnapPath := snap.Path

	// Push the merged result. The engine short-circuits if the tree hasn't changed.
	if err := eng.Push(ctx, &engine.Snapshot{Path: dbPath}); err != nil {
		if gitengine.IsPushRejected(err) {
			// Race with a third pusher: pull again, re-merge, push once more.
			snap2, perr := eng.Pull(ctx)
			if perr != nil {
				return fmt.Errorf("sync: retry pull: %w", perr)
			}
			defer os.RemoveAll(filepath.Dir(snap2.Path))
			if _, merr := db.Merge(ctx, local, snap2.Path, st.ActorID); merr != nil {
				return fmt.Errorf("sync: retry merge: %w", merr)
			}
			// engine.Pull mutated state.LastCommit to the freshly fetched
			// commit; that's the actual parent of the next push.
			parentSnapPath = snap2.Path
			prePushCommit = eng.State().LastCommit
			if err := eng.Push(ctx, &engine.Snapshot{Path: dbPath}); err != nil {
				return fmt.Errorf("sync: retry push: %w", err)
			}
		} else {
			return fmt.Errorf("sync: push: %w", err)
		}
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
		delta, err := db.PushDelta(ctx, local, parentSnapPath)
		if err != nil {
			return fmt.Errorf("sync: push delta: %w", err)
		}
		out["pushed"] = pushSummary{
			Commit:     finalES.LastCommit,
			Parent:     prePushCommit,
			MergeStats: delta,
		}
	}
	emitJSON(out)
	return nil
}

func emitJSON(v any) {
	_ = json.NewEncoder(os.Stdout).Encode(v)
}
