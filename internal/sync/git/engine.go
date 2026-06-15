package git

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"time"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/sync/engine"
)

// Config is the per-install git engine configuration. Loaded from
// `config.toml` by the CLI layer.
type Config struct {
	Remote string // git URL (ssh, https, or local path)
	Branch string // single branch used as sync transport, e.g. "main"

	// GitDir is the engine's ephemeral bare repo (per-install). The engine
	// uses it as GIT_DIR for fetch/push plumbing without requiring a working
	// tree.
	GitDir string
}

// State is the engine's slice of the sync-state.json (`engine_state` blob).
// Tracks the parent for the next push: each push chains on LastCommit, and
// non-fast-forward rejection triggers a re-Pull + re-Merge + re-Push.
type State struct {
	LastCommit string `json:"last_commit,omitempty"`
}

// Engine implements engine.Engine over git. Construct via New.
type Engine struct {
	cfg      Config
	state    State
	actor    string
	hostname string
	username string
}

// New constructs an Engine. Initializes the bare repo if not present.
func New(cfg Config, state State, actorID string) (*Engine, error) {
	if err := os.MkdirAll(filepath.Dir(cfg.GitDir), 0o755); err != nil {
		return nil, fmt.Errorf("git engine: parent dir: %w", err)
	}
	if _, err := os.Stat(cfg.GitDir); os.IsNotExist(err) {
		if err := runGit("", "init", "--bare", cfg.GitDir); err != nil {
			return nil, fmt.Errorf("git engine: init bare: %w", err)
		}
	}
	host, _ := os.Hostname()
	uname := os.Getenv("USER")
	if u, err := user.Current(); err == nil && u.Username != "" {
		uname = u.Username
	}
	return &Engine{cfg: cfg, state: state, actor: actorID, hostname: host, username: uname}, nil
}

// State returns the engine's current bookkeeping (for the state writer).
func (e *Engine) State() State { return e.state }

// Pull fetches the sync branch and decodes it into a temp Snapshot DB.
// If the remote branch does not exist yet, returns a Snapshot with an empty
// freshly-migrated DB.
func (e *Engine) Pull(ctx context.Context) (*engine.Snapshot, error) {
	tmpDir, err := os.MkdirTemp("", "things-sync-pull-*")
	if err != nil {
		return nil, err
	}
	snapDBPath := filepath.Join(tmpDir, "snapshot.db")
	snap, err := db.Open(snapDBPath)
	if err != nil {
		os.RemoveAll(tmpDir)
		return nil, err
	}

	// Best-effort fetch. Missing branch is not an error — first sync from an
	// empty remote returns an empty snapshot.
	if _, err := runGitOut(e.cfg.GitDir, "fetch", e.cfg.Remote, e.cfg.Branch); err != nil {
		if !looksLikeMissingRef(err.Error()) {
			snap.Close()
			os.RemoveAll(tmpDir)
			return nil, fmt.Errorf("git fetch: %w", err)
		}
		snap.Close()
		return &engine.Snapshot{Path: snapDBPath}, nil
	}

	commitSHA, err := runGitOut(e.cfg.GitDir, "rev-parse", "FETCH_HEAD")
	if err != nil {
		snap.Close()
		os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("rev-parse FETCH_HEAD: %w", err)
	}
	commitSHA = strings.TrimSpace(commitSHA)

	files := &Files{}
	for _, p := range []struct {
		name     string
		into     *[]byte
		optional bool
	}{
		{"things.ndjson", &files.Things, false},
		{"properties.ndjson", &files.Properties, false},
		{"edges.ndjson", &files.Edges, false},
		{"meta.json", &files.Meta, false},
		// changes.ndjson, facets.ndjson, comments.ndjson are absent from older
		// snapshots (pre-v3 / pre-v7). Missing files are tolerated; schema-version
		// gating handles the other direction (newer remote → refuse).
		{"changes.ndjson", &files.Changes, true},
		{"facets.ndjson", &files.Facets, true},
		{"comments.ndjson", &files.Comments, true},
	} {
		data, gerr := runGitOutBytes(e.cfg.GitDir, "show", commitSHA+":"+p.name)
		if gerr != nil {
			if p.optional {
				continue
			}
			snap.Close()
			os.RemoveAll(tmpDir)
			return nil, fmt.Errorf("git show %s: %w", p.name, gerr)
		}
		*p.into = data
	}

	localVer, err := snapshotSchemaVersion(ctx, snap)
	if err != nil {
		snap.Close()
		os.RemoveAll(tmpDir)
		return nil, err
	}
	if err := e.checkSchemaVersion(files.Meta, localVer); err != nil {
		snap.Close()
		os.RemoveAll(tmpDir)
		return nil, err
	}

	if err := Import(ctx, snap, files); err != nil {
		snap.Close()
		os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("import snapshot: %w", err)
	}
	snap.Close()
	e.state.LastCommit = commitSHA
	return &engine.Snapshot{Path: snapDBPath}, nil
}

// Push exports the given DB (passed in as a Snapshot path) and pushes it as a
// new commit to the configured branch. The commit is parented on
// state.LastCommit (the commit observed by the most recent Pull), so the
// branch grows as a real linear history rather than a sequence of orphaned
// roots. The push is a regular (non-force) push: on non-fast-forward rejection
// the caller is expected to re-Pull, re-Merge, and re-Push.
func (e *Engine) Push(ctx context.Context, s *engine.Snapshot) error {
	src, err := db.Open(s.Path)
	if err != nil {
		return fmt.Errorf("push: open snapshot: %w", err)
	}
	defer src.Close()

	files, err := Export(ctx, src, e.actor, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	if err != nil {
		return fmt.Errorf("push: export: %w", err)
	}

	treeSHA, err := e.hashTree(files)
	if err != nil {
		return fmt.Errorf("push: %w", err)
	}

	// If we already pushed this exact tree, short-circuit.
	if e.state.LastCommit != "" {
		existingTree, _ := runGitOut(e.cfg.GitDir, "rev-parse", e.state.LastCommit+"^{tree}")
		if strings.TrimSpace(existingTree) == treeSHA {
			return nil
		}
	}

	commitSHA, err := e.commitTree(treeSHA, e.state.LastCommit, files)
	if err != nil {
		return fmt.Errorf("push: %w", err)
	}

	pushSpec := commitSHA + ":refs/heads/" + e.cfg.Branch
	if err := runGit(e.cfg.GitDir, "push", e.cfg.Remote, pushSpec); err != nil {
		if looksLikeNonFastForward(err.Error()) {
			return &PushRejectedError{
				Remote:           e.cfg.Remote,
				Branch:           e.cfg.Branch,
				LocalCommit:      commitSHA,
				ExpectedRemote:   e.state.LastCommit,
				UnderlyingErrMsg: err.Error(),
			}
		}
		return fmt.Errorf("push: %w", err)
	}
	e.state.LastCommit = commitSHA
	return nil
}

// commitMessage formats the per-push commit subject. The format is intended
// to be human-readable provenance in `git log` without requiring a body.
func (e *Engine) commitMessage(files *Files) string {
	ts := time.Now().UTC().Format("2006-01-02T15:04:05Z")
	who := e.username
	if who == "" {
		who = "unknown"
	}
	host := e.hostname
	if host == "" {
		host = "unknown"
	}
	return fmt.Sprintf("sync: snapshot %s from %s@%s (actor %s) — %d things, %d props, %d edges, %d comments, %d changes, %d facets",
		ts, who, host, e.actor,
		countLines(files.Things), countLines(files.Properties), countLines(files.Edges),
		countLines(files.Comments), countLines(files.Changes), countLines(files.Facets),
	)
}

func countLines(b []byte) int { return bytes.Count(b, []byte{'\n'}) }

// hashTree hashes the seven wire files into the engine's object DB and writes a
// tree object, returning its SHA. The file order is fixed so mktree input is
// deterministic. Shared by Push and ResetRemote.
func (e *Engine) hashTree(files *Files) (string, error) {
	blobs := map[string]string{}
	for _, f := range []struct {
		name string
		data []byte
	}{
		{"things.ndjson", files.Things},
		{"properties.ndjson", files.Properties},
		{"edges.ndjson", files.Edges},
		{"comments.ndjson", files.Comments},
		{"changes.ndjson", files.Changes},
		{"facets.ndjson", files.Facets},
		{"meta.json", files.Meta},
	} {
		sha, err := hashObject(e.cfg.GitDir, f.data)
		if err != nil {
			return "", fmt.Errorf("hash %s: %w", f.name, err)
		}
		blobs[f.name] = sha
	}
	var tree bytes.Buffer
	for _, n := range []string{"changes.ndjson", "comments.ndjson", "edges.ndjson", "facets.ndjson", "meta.json", "properties.ndjson", "things.ndjson"} {
		fmt.Fprintf(&tree, "100644 blob %s\t%s\n", blobs[n], n)
	}
	treeSHA, err := runGitInOut(e.cfg.GitDir, tree.Bytes(), "mktree")
	if err != nil {
		return "", fmt.Errorf("mktree: %w", err)
	}
	return strings.TrimSpace(treeSHA), nil
}

// commitTree writes a commit object for treeSHA carrying the standard provenance
// message. parent is the parent commit SHA, or "" for a parentless root commit
// (used by ResetRemote). Shared by Push and ResetRemote.
func (e *Engine) commitTree(treeSHA, parent string, files *Files) (string, error) {
	args := []string{"commit-tree", treeSHA}
	if parent != "" {
		args = append(args, "-p", parent)
	}
	commitSHA, err := runGitInOut(e.cfg.GitDir, []byte(e.commitMessage(files)), args...)
	if err != nil {
		return "", fmt.Errorf("commit-tree: %w", err)
	}
	return strings.TrimSpace(commitSHA), nil
}

// ResetResult reports what ResetRemote published: the new root commit and the
// per-table row counts that went over the wire. Surfaced to the user so a reset
// is never silent about how much state it just made authoritative.
type ResetResult struct {
	Commit     string
	Things     int
	Properties int
	Edges      int
	Comments   int
	Changes    int
	Facets     int
}

// ResetRemote republishes the given DB as a fresh, parentless root commit on the
// sync branch, force-pushing over whatever history the remote holds. It is the
// deliberate "local is authoritative, overwrite the remote" recovery path for a
// remote left carrying a payload this binary won't pull (e.g. an older wire
// format). Unlike Push it does not pull, does not parent on state.LastCommit,
// and force-pushes. On success state.LastCommit is the new commit, so a
// subsequent plain Push is a no-op.
func (e *Engine) ResetRemote(ctx context.Context, s *engine.Snapshot) (*ResetResult, error) {
	src, err := db.Open(s.Path)
	if err != nil {
		return nil, fmt.Errorf("reset-remote: open snapshot: %w", err)
	}
	defer src.Close()

	files, err := Export(ctx, src, e.actor, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	if err != nil {
		return nil, fmt.Errorf("reset-remote: export: %w", err)
	}

	// Integrity floor: never publish an empty baseline. A reset makes the local
	// DB the sole source of truth by force; doing that with zero things would
	// overwrite remote history with nothing — almost always a wrong THINGS_DB or
	// a broken local DB, not an intentional wipe. Refuse before touching git.
	things := countLines(files.Things)
	if things == 0 {
		return nil, fmt.Errorf("reset-remote: refusing to publish an empty baseline (local DB has 0 things) — check THINGS_DB and the local DB before overwriting the remote")
	}

	treeSHA, err := e.hashTree(files)
	if err != nil {
		return nil, fmt.Errorf("reset-remote: %w", err)
	}
	commitSHA, err := e.commitTree(treeSHA, "", files)
	if err != nil {
		return nil, fmt.Errorf("reset-remote: %w", err)
	}

	pushSpec := commitSHA + ":refs/heads/" + e.cfg.Branch
	if err := runGit(e.cfg.GitDir, "push", "--force", e.cfg.Remote, pushSpec); err != nil {
		return nil, fmt.Errorf("reset-remote: force push: %w", err)
	}
	e.state.LastCommit = commitSHA
	return &ResetResult{
		Commit:     commitSHA,
		Things:     things,
		Properties: countLines(files.Properties),
		Edges:      countLines(files.Edges),
		Comments:   countLines(files.Comments),
		Changes:    countLines(files.Changes),
		Facets:     countLines(files.Facets),
	}, nil
}

// PushRejectedError is returned when the remote rejects a push as
// non-fast-forward (another machine pushed concurrently). Callers should
// re-Pull, re-Merge, and retry the Push.
type PushRejectedError struct {
	Remote           string
	Branch           string
	LocalCommit      string
	ExpectedRemote   string
	UnderlyingErrMsg string
}

func (e *PushRejectedError) Error() string {
	return fmt.Sprintf("git push rejected: remote=%s branch=%s expected=%s local=%s: %s",
		e.Remote, e.Branch, e.ExpectedRemote, e.LocalCommit, e.UnderlyingErrMsg)
}

// IsPushRejected reports whether err is a PushRejectedError.
func IsPushRejected(err error) bool {
	var pe *PushRejectedError
	return errors.As(err, &pe)
}

// ErrSchemaTooNew is returned by Pull when the remote's schema_version exceeds
// what this binary knows how to read. The remediation is to upgrade this binary
// so both machines run the same schema version (see docs/sync.md).
var ErrSchemaTooNew = errors.New("git engine: remote schema version is newer than this binary supports — upgrade this binary so both machines run the same schema version")

// ErrSchemaTooOld is returned by Pull when the remote's schema_version is older
// than this binary's. An older snapshot carries data shapes this binary's
// migrations have moved past; importing it would inject stale values. We fail
// loud rather than silently merge incompatible data — forward migration of old
// snapshots is a separate, not-yet-built capability. The remediation is to
// upgrade the other machine's binary (or re-baseline the remote) so both run
// the same schema version (see docs/sync.md).
var ErrSchemaTooOld = errors.New("git engine: remote schema version is older than this binary supports — upgrade the other machine's binary (or re-baseline the remote) so both run the same schema version")

// checkSchemaVersion refuses a remote whose wire version differs from the local
// DB's, in either direction. localVer is the snapshot DB's PRAGMA user_version —
// the version this binary's migrations produce — so the gate needs no separate
// constant to track.
func (e *Engine) checkSchemaVersion(metaRaw []byte, localVer int) error {
	var m Meta
	if err := json.Unmarshal(metaRaw, &m); err != nil {
		return fmt.Errorf("decode meta.json: %w", err)
	}
	if m.SchemaVersion > localVer {
		return fmt.Errorf("%w: remote=%d local=%d", ErrSchemaTooNew, m.SchemaVersion, localVer)
	}
	if m.SchemaVersion < localVer {
		return fmt.Errorf("%w: remote=%d local=%d", ErrSchemaTooOld, m.SchemaVersion, localVer)
	}
	return nil
}

// snapshotSchemaVersion reads the freshly-migrated snapshot DB's PRAGMA
// user_version — the local binary's schema version.
func snapshotSchemaVersion(ctx context.Context, d *db.DB) (int, error) {
	conn, err := d.Conn(ctx)
	if err != nil {
		return 0, err
	}
	defer d.Put(conn)
	return db.SchemaVersion(conn)
}

// --- git plumbing helpers ---

func runGit(gitDir string, args ...string) error {
	cmd := exec.Command("git", args...)
	if gitDir != "" {
		cmd.Env = append(os.Environ(), "GIT_DIR="+gitDir)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s: %w", strings.TrimSpace(stderr.String()), err)
	}
	return nil
}

func runGitOut(gitDir string, args ...string) (string, error) {
	b, err := runGitOutBytes(gitDir, args...)
	return string(b), err
}

func runGitOutBytes(gitDir string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", args...)
	if gitDir != "" {
		cmd.Env = append(os.Environ(), "GIT_DIR="+gitDir)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return stdout.Bytes(), fmt.Errorf("git %s: %w (stderr: %s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

func runGitInOut(gitDir string, stdin []byte, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	if gitDir != "" {
		cmd.Env = append(os.Environ(), "GIT_DIR="+gitDir)
	}
	cmd.Stdin = bytes.NewReader(stdin)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("git %s: %w (stderr: %s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

func hashObject(gitDir string, data []byte) (string, error) {
	out, err := runGitInOut(gitDir, data, "hash-object", "-w", "--stdin")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

func looksLikeNonFastForward(s string) bool {
	s = strings.ToLower(s)
	return strings.Contains(s, "non-fast-forward") ||
		strings.Contains(s, "fetch first") ||
		strings.Contains(s, "rejected") ||
		strings.Contains(s, "stale info")
}

func looksLikeMissingRef(s string) bool {
	s = strings.ToLower(s)
	return strings.Contains(s, "couldn't find remote ref") ||
		strings.Contains(s, "no such ref") ||
		strings.Contains(s, "not our ref")
}
