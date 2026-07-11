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
// `config.json` by the CLI layer.
type Config struct {
	Remote string // git URL (ssh, https, or local path)
	Branch string // single branch used as sync transport, e.g. "main"

	// Scopes is the remote's scope filter: an OR list of typed scope
	// identifiers. Empty means the remote receives an unfiltered export. Push
	// passes these to Export as the ExportOptions.Scopes.
	Scopes []string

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

// Engine is the git-backed sync transport. Construct via New.
type Engine struct {
	cfg      Config
	state    State
	hostname string
	username string
	exported *Files // wire files built by the most recent Push (see LastExport)
}

// New constructs an Engine. Initializes the bare repo if not present.
func New(cfg Config, state State) (*Engine, error) {
	if err := os.MkdirAll(filepath.Dir(cfg.GitDir), 0o755); err != nil {
		return nil, fmt.Errorf("git engine: parent dir: %w", err)
	}
	if _, err := os.Stat(cfg.GitDir); os.IsNotExist(err) {
		if err := runGit("", "init", "--bare", cfg.GitDir); err != nil {
			return nil, fmt.Errorf("git engine: init bare: %w", err)
		}
	}
	if err := configureCommitIdentity(cfg.GitDir); err != nil {
		return nil, fmt.Errorf("git engine: configure commit identity: %w", err)
	}
	host, _ := os.Hostname()
	uname := os.Getenv("USER")
	if u, err := user.Current(); err == nil && u.Username != "" {
		uname = u.Username
	}
	return &Engine{cfg: cfg, state: state, hostname: host, username: uname}, nil
}

// State returns the engine's current bookkeeping (for the state writer).
func (e *Engine) State() State { return e.state }

// LastExport returns the wire files built by the most recent Push, or nil if
// Push has not run. The caller reuses these to compute push stats instead of
// re-running the (filtered) export a second time.
func (e *Engine) LastExport() *Files { return e.exported }

// Pull fetches the sync branch and decodes it into a temp Snapshot DB.
// If the remote branch does not exist yet, returns a Snapshot with an empty
// freshly-migrated DB.
func (e *Engine) Pull(ctx context.Context) (*engine.Snapshot, error) {
	tmpDir, err := os.MkdirTemp("", "things-sync-pull-*")
	if err != nil {
		return nil, err
	}
	snapDBPath := filepath.Join(tmpDir, "snapshot.db")

	// Best-effort fetch. Missing branch is not an error — first sync from an
	// empty remote returns an empty, freshly-migrated snapshot.
	if _, err := runGitOut(e.cfg.GitDir, "fetch", "--", e.cfg.Remote, e.cfg.Branch); err != nil {
		if !looksLikeMissingRef(err.Error()) {
			os.RemoveAll(tmpDir)
			return nil, fmt.Errorf("git fetch: %w", err)
		}
		empty, oerr := db.Open(snapDBPath)
		if oerr != nil {
			os.RemoveAll(tmpDir)
			return nil, oerr
		}
		empty.Close()
		return &engine.Snapshot{Path: snapDBPath}, nil
	}

	commitSHA, err := runGitOut(e.cfg.GitDir, "rev-parse", "FETCH_HEAD")
	if err != nil {
		os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("rev-parse FETCH_HEAD: %w", err)
	}
	commitSHA = strings.TrimSpace(commitSHA)

	files := &Files{}
	for _, p := range []struct {
		names    []string
		into     *[]byte
		optional bool
	}{
		{[]string{"things.jsonl", "things.ndjson"}, &files.Things, false},
		{[]string{"properties.jsonl", "properties.ndjson"}, &files.Properties, false},
		{[]string{"edges.jsonl", "edges.ndjson"}, &files.Edges, false},
		{[]string{"meta.json"}, &files.Meta, false},
		// facets.jsonl and comments.jsonl are absent from older snapshots
		// (pre-v3 / pre-v7). Missing files are tolerated; an older remote is
		// forward-migrated, a newer one is refused. A pre-drop snapshot's
		// changes.ndjson is simply not fetched — the table is gone, so the codec
		// no longer imports it. The reader tries .jsonl first and falls back to
		// legacy .ndjson so existing remotes still import.
		{[]string{"facets.jsonl", "facets.ndjson"}, &files.Facets, true},
		{[]string{"comments.jsonl", "comments.ndjson"}, &files.Comments, true},
		{[]string{"goals.jsonl"}, &files.Goals, true},
		{[]string{"stamps.jsonl"}, &files.Stamps, true},
	} {
		var data []byte
		var gerr error
		for _, name := range p.names {
			data, gerr = runGitOutBytes(e.cfg.GitDir, "show", commitSHA+":"+name)
			if gerr == nil {
				break
			}
		}
		if gerr != nil {
			if p.optional {
				continue
			}
			os.RemoveAll(tmpDir)
			return nil, fmt.Errorf("git show %s: %w", p.names[0], gerr)
		}
		*p.into = data
	}

	var meta Meta
	if err := json.Unmarshal(files.Meta, &meta); err != nil {
		os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("decode meta.json: %w", err)
	}
	// Compare against TargetSchemaVersion, not a migration count: schema_version
	// is the explicit migration filename version stamped into PRAGMA user_version.
	localVer := db.TargetSchemaVersion()
	if meta.SchemaVersion > localVer {
		os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("%w: remote=%d local=%d", ErrSchemaTooNew, meta.SchemaVersion, localVer)
	}
	earliest := db.EarliestSchemaVersion()
	// Version 0 is reserved for an empty DB, not a syncable remote snapshot. A
	// remote below this binary's earliest embedded migration has no schema this
	// binary can migrate forward from, so refuse before OpenAtVersion/Import can
	// fail with a generic missing-table or unsupported-version error.
	if meta.SchemaVersion < earliest {
		os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("git engine: remote snapshot schema_version=%d is older than earliest supported schema version %d; upgrade with an older binary first", meta.SchemaVersion, earliest)
	}
	if !db.SupportedSchemaVersion(meta.SchemaVersion) {
		os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("git engine: remote snapshot schema_version=%d is not supported by this binary; upgrade with a binary that embeds that migration version", meta.SchemaVersion)
	}

	// OpenAtVersion accepts 0 or an exact embedded migration filename version. For
	// sync, version 0 and below-earliest remotes were refused above, so this opens
	// the snapshot at the remote's exact wire shape, imports its JSON Lines, then — if
	// the remote is older — reopens at the full schema so the migration runner
	// forward-migrates the imported rows to TargetSchemaVersion before Merge.
	atRemote, err := db.OpenAtVersion(snapDBPath, meta.SchemaVersion)
	if err != nil {
		os.RemoveAll(tmpDir)
		return nil, err
	}
	if err := Import(ctx, atRemote, files); err != nil {
		atRemote.Close()
		os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("import snapshot: %w", err)
	}
	atRemote.Close()

	if meta.SchemaVersion < localVer {
		migrated, err := db.Open(snapDBPath)
		if err != nil {
			os.RemoveAll(tmpDir)
			return nil, fmt.Errorf("forward-migrate snapshot: %w", err)
		}
		migrated.Close()
	}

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

	var opts *ExportOptions
	if len(e.cfg.Scopes) > 0 {
		opts = &ExportOptions{Scopes: e.cfg.Scopes}
	}
	files, err := Export(ctx, src, opts)
	if err != nil {
		return fmt.Errorf("push: export: %w", err)
	}
	e.exported = files // retained so the caller can diff stats without re-exporting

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
	if err := runGit(e.cfg.GitDir, "push", "--", e.cfg.Remote, pushSpec); err != nil {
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
	return fmt.Sprintf("sync: snapshot %s from %s@%s — %d things, %d props, %d edges, %d comments, %d facets, %d goals, %d stamps",
		ts, who, host,
		countLines(files.Things), countLines(files.Properties), countLines(files.Edges),
		countLines(files.Comments), countLines(files.Facets), countLines(files.Goals), countLines(files.Stamps),
	)
}

func countLines(b []byte) int { return bytes.Count(b, []byte{'\n'}) }

// hashTree hashes the eight wire files into the engine's object DB and writes a
// tree object, returning its SHA. The file order is fixed so mktree input is
// deterministic.
func (e *Engine) hashTree(files *Files) (string, error) {
	blobs := map[string]string{}
	for _, f := range []struct {
		name string
		data []byte
	}{
		{"things.jsonl", files.Things},
		{"properties.jsonl", files.Properties},
		{"edges.jsonl", files.Edges},
		{"comments.jsonl", files.Comments},
		{"facets.jsonl", files.Facets},
		{"goals.jsonl", files.Goals},
		{"stamps.jsonl", files.Stamps},
		{"meta.json", files.Meta},
	} {
		sha, err := hashObject(e.cfg.GitDir, f.data)
		if err != nil {
			return "", fmt.Errorf("hash %s: %w", f.name, err)
		}
		blobs[f.name] = sha
	}
	var tree bytes.Buffer
	for _, n := range []string{"comments.jsonl", "edges.jsonl", "facets.jsonl", "goals.jsonl", "meta.json", "properties.jsonl", "stamps.jsonl", "things.jsonl"} {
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
// (the genesis push to a branchless remote).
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

// CheckRemote verifies that the git remote at url is reachable. It is the
// connectivity probe `things sync setup` runs before writing config, kept in
// this package so every git invocation goes through the same plumbing and error
// wrapping rather than a one-off exec at the command layer.
func CheckRemote(url string) error {
	// The `--` separator makes the URL an operand, never a flag: a leading-`-`
	// URL can't be parsed as an option to git ls-remote (argument injection).
	if err := runGit("", "ls-remote", "--", url); err != nil {
		return fmt.Errorf("git ls-remote %s: %w", url, err)
	}
	return nil
}

// --- git plumbing helpers ---

func configureCommitIdentity(gitDir string) error {
	if err := runGit(gitDir, "config", "user.name", "things sync"); err != nil {
		return err
	}
	if err := runGit(gitDir, "config", "user.email", "things-sync@localhost"); err != nil {
		return err
	}
	return nil
}

func runGit(gitDir string, args ...string) error {
	cmd := exec.Command("git", args...)
	if gitDir != "" {
		cmd.Env = append(os.Environ(), "GIT_DIR="+gitDir)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("git %s: %w (stderr: %s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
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
