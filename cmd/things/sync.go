package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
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
	Force  bool   `help:"Overwrite an existing config.json."`
}

type SyncStatusCmd struct{}
type SyncRunCmd struct {
	Remote string `help:"Sync only the named remote (default: all configured remotes)."`
}

// pushSummary is the JSON shape emitted for the `pushed` block: commit/parent
// SHAs plus the push-direction classifier summary. Embeds SyncStats so the
// field tags stay the single source of truth.
type pushSummary struct {
	Commit string `json:"commit"`
	Parent string `json:"parent"`
	db.SyncStats
}

// syncResult is the outcome of one pull → merge → push cycle.
type syncResult struct {
	Stats         db.SyncStats // merge stats from this cycle's pull
	SnapPath      string       // snapshot path the push was based on
	PrePushCommit string       // engine commit before the push (its parent)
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

	cfg := &config.Config{Remotes: []config.Remote{{Name: "default", Remote: c.URL, Branch: c.Branch}}}
	if err := cfg.Save(dir); err != nil {
		return fmt.Errorf("sync setup: save config: %w", err)
	}

	// Run an initial sync. With an empty remote this is a seeding push; with
	// a populated remote it's a pull+merge into local. Either way: identical
	// path on every subsequent sync.
	if err := runSync(ctx, dir, st, cfg.Remotes); err != nil {
		return fmt.Errorf("sync setup: initial sync: %w", err)
	}

	emitJSON(map[string]any{
		"setup":    "ok",
		"remote":   cfg.Remotes[0].Remote,
		"branch":   cfg.Remotes[0].Branch,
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
	warnOrphanedBackends(env.cfg, env.st)
	remotes := env.cfg.Remotes
	if c.Remote != "" {
		r, ok := findRemote(env.cfg, c.Remote)
		if !ok {
			return fmt.Errorf("sync run: no remote named %q in config.json", c.Remote)
		}
		remotes = []config.Remote{r}
	}
	return runSync(ctx, env.configDir, env.st, remotes)
}

// warnOrphanedBackends prints a stderr notice for each sync-state backend whose
// remote no longer exists in config.json — e.g. a remote renamed or removed by
// hand-editing the config. Nothing prunes these automatically: the orphaned
// engine state and its sync-<name>.git repo are inert but linger, so the warning
// surfaces the drift. Names are sorted for stable output.
func warnOrphanedBackends(cfg *config.Config, st *state.State) {
	known := make(map[string]bool, len(cfg.Remotes))
	for _, r := range cfg.Remotes {
		known[r.Name] = true
	}
	var orphans []string
	for name := range st.Backends {
		if !known[name] {
			orphans = append(orphans, name)
		}
	}
	sort.Strings(orphans)
	for _, name := range orphans {
		fmt.Fprintf(os.Stderr, "warning: sync state has backend %q with no matching remote in config.json (orphaned; sync-%s.git and its state are unused)\n", name, name)
	}
}

// findRemote returns the remote with the given name, or ok=false if none match.
func findRemote(cfg *config.Config, name string) (config.Remote, bool) {
	for _, r := range cfg.Remotes {
		if r.Name == name {
			return r, true
		}
	}
	return config.Remote{}, false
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
	warnOrphanedBackends(env.cfg, env.st)
	for _, r := range env.cfg.Remotes {
		be := env.st.Backends[r.Name]
		var es gitengine.State
		if len(be.EngineState) > 0 {
			_ = json.Unmarshal(be.EngineState, &es)
		}
		emitJSON(map[string]any{
			"name":           r.Name,
			"remote":         r.Remote,
			"branch":         r.Branch,
			"actor_id":       env.st.ActorID,
			"last_synced_at": be.LastSyncedAt,
			"last_commit":    es.LastCommit,
		})
	}
	return nil
}

// runSync runs an independent pull→merge→push cycle for each remote in turn,
// sharing one process lock and one open local DB. A failure on one remote is
// recorded and reported but does not skip the rest; if any remote failed the
// combined error surfaces so the process exits non-zero. Used by both setup's
// initial sync and the `things sync` command.
func runSync(ctx context.Context, dir string, st *state.State, remotes []config.Remote) error {
	lock, err := state.AcquireSyncLock(dir)
	if err != nil {
		return err
	}
	defer lock.Release()

	if err := migrateLegacyBareRepo(dir); err != nil {
		return fmt.Errorf("sync: migrate bare repo: %w", err)
	}

	dbPath := syncDBPath(dir)
	local, err := db.Open(dbPath)
	if err != nil {
		return fmt.Errorf("sync: open local db: %w", err)
	}
	defer local.Close()

	var errs []error
	for _, r := range remotes {
		out, err := syncRemote(ctx, dir, st, r, local, dbPath)
		if err != nil {
			errs = append(errs, fmt.Errorf("remote %q: %w", r.Name, err))
			emitJSON(map[string]any{"name": r.Name, "error": err.Error()})
			continue
		}
		emitJSON(out)
	}

	// Persist all advanced backend state once at the end. Each successful
	// remote already updated st.Backends[name] in place.
	if err := st.Save(dir); err != nil {
		return fmt.Errorf("sync: save state: %w", err)
	}
	return errors.Join(errs...)
}

// syncRemote runs one remote's pull→merge→push cycle against its own bare repo
// (sync-<name>.git) and engine state (st.Backends[<name>]). On success it
// updates st.Backends[<name>] in place (the caller persists) and returns the
// NDJSON summary line for this remote.
func syncRemote(ctx context.Context, dir string, st *state.State, r config.Remote, local *db.DB, dbPath string) (map[string]any, error) {
	be := st.Backends[r.Name]
	var es gitengine.State
	if len(be.EngineState) > 0 {
		_ = json.Unmarshal(be.EngineState, &es)
	}

	scopes := r.ScopeFilters()
	gitDir := filepath.Join(dir, "sync-"+r.Name+".git")
	eng, err := gitengine.New(gitengine.Config{Remote: r.Remote, Branch: r.Branch, Scopes: scopes, GitDir: gitDir}, es, st.ActorID)
	if err != nil {
		return nil, err
	}

	// Snapshot dirs from each pull are cleaned up when this remote finishes,
	// not per cycle: the pulled snapshot must survive until the post-push
	// change accounting below.
	var snapDirs []string
	defer func() {
		for _, d := range snapDirs {
			os.RemoveAll(d)
		}
	}()

	// syncCycle runs one pull → merge → push. engine.Pull mutates
	// state.LastCommit to the freshly fetched commit, so PrePushCommit is read
	// after the pull. Its push may be rejected as non-fast-forward; syncWithRetry
	// owns the retry semantics.
	syncCycle := func() (syncResult, error) {
		snap, err := eng.Pull(ctx)
		if err != nil {
			return syncResult{}, fmt.Errorf("pull: %w", err)
		}
		snapDirs = append(snapDirs, filepath.Dir(snap.Path))
		stats, err := db.Merge(ctx, local, snap.Path)
		if err != nil {
			return syncResult{SnapPath: snap.Path}, fmt.Errorf("merge: %w", err)
		}
		return syncResult{
			Stats:         stats,
			SnapPath:      snap.Path,
			PrePushCommit: eng.State().LastCommit,
		}, eng.Push(ctx, &engine.Snapshot{Path: dbPath})
	}

	res, err := syncWithRetry(syncCycle)
	if err != nil {
		return nil, err
	}

	finalES := eng.State()
	finalESBytes, _ := json.Marshal(finalES)
	now := db.FormatMS(time.Now().UnixMilli())
	st.Backends[r.Name] = state.Backend{LastSyncedAt: now, EngineState: finalESBytes}

	out := map[string]any{
		"name":           r.Name,
		"sync":           "ok",
		"last_synced_at": now,
		"last_commit":    finalES.LastCommit,
		"pulled":         res.Stats,
		"pushed":         nil,
	}
	if finalES.LastCommit != res.PrePushCommit {
		pushed, err := pushStats(ctx, local, scopes, res.SnapPath, eng.LastExport())
		if err != nil {
			return nil, fmt.Errorf("push stats: %w", err)
		}
		out["pushed"] = pushSummary{
			Commit:    finalES.LastCommit,
			Parent:    res.PrePushCommit,
			SyncStats: pushed,
		}
	}
	return out, nil
}

// pushStats reports what this remote's push added/updated/removed against its
// parent snapshot. For a filtered remote the stats must reflect the filtered
// export, not the full local DB, so it imports the exact wire files the engine
// just pushed (pushed) into a temp DB and diffs that — the report is derived
// from the one export the push already built, never a re-derived copy. An
// unfiltered remote diffs the full local DB directly.
func pushStats(ctx context.Context, local *db.DB, scopes []string, parentSnap string, pushed *gitengine.Files) (db.SyncStats, error) {
	if len(scopes) == 0 {
		return db.PushStats(ctx, local, parentSnap)
	}
	if pushed == nil {
		return db.SyncStats{}, errors.New("no exported files from push")
	}

	tmpDir, err := os.MkdirTemp("", "things-pushstats-*")
	if err != nil {
		return db.SyncStats{}, err
	}
	defer os.RemoveAll(tmpDir)

	snap, err := db.Open(filepath.Join(tmpDir, "filtered.db"))
	if err != nil {
		return db.SyncStats{}, err
	}
	defer snap.Close()
	if err := gitengine.Import(ctx, snap, pushed); err != nil {
		return db.SyncStats{}, fmt.Errorf("import: %w", err)
	}
	return db.PushStats(ctx, snap, parentSnap)
}

// migrateLegacyBareRepo renames the pre-multi-remote bare repo (sync.git) to the
// default remote's path (sync-default.git) so an existing single-remote install
// keeps its fetched history. Idempotent and silent: it acts only when sync.git
// exists and sync-default.git does not, and is a no-op otherwise.
func migrateLegacyBareRepo(dir string) error {
	oldPath := filepath.Join(dir, "sync.git")
	newPath := filepath.Join(dir, "sync-default.git")
	if !dirExists(oldPath) || dirExists(newPath) {
		return nil
	}
	return os.Rename(oldPath, newPath)
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// syncWithRetry runs one pull → merge → push cycle, and on a non-fast-forward
// push rejection (a third writer raced us) runs exactly one more cycle, which
// re-pulls onto the winner and re-merges before pushing again. A second
// rejection — or any other error — is returned to the caller.
//
// res.Stats ("pulled" in the output) reflects the first pull; a retry re-pulls
// and re-merges but only its push target (SnapPath/PrePushCommit) is carried
// forward — the retry's merge stats are not re-reported.
func syncWithRetry(cycle func() (syncResult, error)) (syncResult, error) {
	res, err := cycle()
	if gitengine.IsPushRejected(err) {
		var retry syncResult
		retry, err = cycle()
		res.SnapPath, res.PrePushCommit = retry.SnapPath, retry.PrePushCommit
	}
	return res, err
}

func emitJSON(v any) {
	_ = json.NewEncoder(os.Stdout).Encode(v)
}
