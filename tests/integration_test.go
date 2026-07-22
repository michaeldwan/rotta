package tests

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/michaeldwan/things/internal/backup"
	"github.com/rogpeppe/go-internal/testscript"
	"zombiezen.com/go/sqlite/sqlitex"
)

// thingsPath returns the path to the things binary, building it on first call.
// Set THINGS_BIN to skip the build and use a pre-built binary.
var thingsPath = sync.OnceValues(func() (string, error) {
	if p := os.Getenv("THINGS_BIN"); p != "" {
		return p, nil
	}
	return buildThings("things-test")
})

var releaseThingsPath = sync.OnceValues(func() (string, error) {
	return buildThings("things-release-test", "-tags", "release")
})

func buildThings(name string, buildArgs ...string) (string, error) {
	bin := filepath.Join(os.TempDir(), name)
	args := append([]string{"build"}, buildArgs...)
	args = append(args, "-o", bin, "../cmd/things")
	out, err := exec.Command("go", args...).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("build: %s\n%s", err, out)
	}
	return bin, nil
}

// newThingsCmd builds an exec.Cmd for the things binary with the testscript's
// working directory, stderr, and forwarded env. Callers set Stdout.
// PATH is forwarded so the binary can shell out to git.
func newThingsCmd(ts *testscript.TestScript, args []string) *exec.Cmd {
	bin, err := thingsPath()
	if err != nil {
		ts.Fatalf("things binary: %v", err)
	}
	return newCmd(ts, bin, args, []string{"THINGS_ISOLATED_DIR", "THINGS_BIN"})
}

func newReleaseThingsCmd(ts *testscript.TestScript, args []string) *exec.Cmd {
	bin, err := releaseThingsPath()
	if err != nil {
		ts.Fatalf("release things binary: %v", err)
	}
	return newCmd(ts, bin, args, []string{"THINGS_DIR", "THINGS_DB"})
}

func newCmd(ts *testscript.TestScript, bin string, args, storageEnv []string) *exec.Cmd {
	cmd := exec.Command(bin, args...)
	// Run in the script's current directory (honors `cd`), not the static
	// $WORK root — project resolution walks up from cwd for .things.toml.
	cmd.Dir = ts.MkAbs(".")
	cmd.Stderr = ts.Stderr()
	keys := []string{
		"HOME", "PATH", "THINGS_ACTOR", "USER", "AI_AGENT", "CLAUDECODE",
		"THINGS_SESSION", "CLAUDE_CODE_SESSION_ID", "THINGS_PROJECT",
		"XDG_CONFIG_HOME", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL",
		"GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
	}
	keys = append(keys, storageEnv...)
	for _, key := range keys {
		if value := ts.Getenv(key); value != "" {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	return cmd
}

func TestScript(t *testing.T) {
	testscript.Run(t, testscript.Params{
		Dir: "testdata",
		Setup: func(env *testscript.Env) error {
			home := filepath.Join(env.WorkDir, "home")
			if err := os.MkdirAll(home, 0o755); err != nil {
				return err
			}
			env.Setenv("HOME", home)
			env.Setenv("THINGS_ISOLATED_DIR", filepath.Join(env.WorkDir, "store"))
			// Default project boundary for scripts that don't exercise
			// resolution. Tests that do (project.txtar, scope.txtar) clear it
			// with `env THINGS_PROJECT=` and set up a .things.toml or git remote.
			env.Setenv("THINGS_PROJECT", "test-project")
			bin, err := thingsPath()
			if err != nil {
				return err
			}
			env.Setenv("THINGS_BIN", bin)
			return nil
		},
		Cmds: map[string]func(ts *testscript.TestScript, neg bool, args []string){
			"things":              cmdThings,
			"things-release":      cmdReleaseThings,
			"things-id":           cmdThingsID,
			"things-goal-id":      cmdThingsGoalID,
			"assert-backup-count": cmdAssertBackupCount,
			"set-updated-at":      cmdSetUpdatedAt,
			"stamp-user-version":  cmdStampUserVersion,
		},
	})
}

// cmdThingsID runs `things <args>`, parses the `id` field from the resulting
// JSON object on stdout, and stores it in the testscript env under the given
// name. Subsequent commands can reference it with $NAME — testscript expands
// env vars in command args, so scripts avoid shell composition for ID reuse.
//
// Usage: things-id NAME <subcommand> [flags...]
func cmdThingsID(ts *testscript.TestScript, neg bool, args []string) {
	if neg {
		ts.Fatalf("things-id does not support negation")
	}
	if len(args) < 2 {
		ts.Fatalf("usage: things-id NAME <things-args...>")
	}
	name, thingsArgs := args[0], args[1:]

	var out bytes.Buffer
	cmd := newThingsCmd(ts, thingsArgs)
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		ts.Fatalf("things-id %v: %v", thingsArgs, err)
	}

	var parsed struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		ts.Fatalf("things-id: parse JSON: %v\noutput: %s", err, out.String())
	}
	if parsed.ID == "" {
		ts.Fatalf("things-id: no id in output: %s", out.String())
	}
	ts.Setenv(name, parsed.ID)
}

// cmdThingsGoalID runs `things <args>` (typically a `show`/`list` call
// projecting goals), parses the first entry of the resulting object's
// top-level `goals` array, and stores its `id` in the testscript env under the
// given name. Goal ids aren't returned by `new`/`update` directly (those
// return the owning thing), so a stamp.txtar seeding a goal reads it back this
// way before stamping it.
//
// Usage: things-goal-id NAME <things-args...>
func cmdThingsGoalID(ts *testscript.TestScript, neg bool, args []string) {
	if neg {
		ts.Fatalf("things-goal-id does not support negation")
	}
	if len(args) < 2 {
		ts.Fatalf("usage: things-goal-id NAME <things-args...>")
	}
	name, thingsArgs := args[0], args[1:]

	var out bytes.Buffer
	cmd := newThingsCmd(ts, thingsArgs)
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		ts.Fatalf("things-goal-id %v: %v", thingsArgs, err)
	}

	var parsed struct {
		Goals []struct {
			ID string `json:"id"`
		} `json:"goals"`
	}
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		ts.Fatalf("things-goal-id: parse JSON: %v\noutput: %s", err, out.String())
	}
	if len(parsed.Goals) == 0 {
		ts.Fatalf("things-goal-id: no goals in output: %s", out.String())
	}
	ts.Setenv(name, parsed.Goals[0].ID)
}

func cmdThings(ts *testscript.TestScript, neg bool, args []string) {
	runThingsCmd(ts, neg, newThingsCmd(ts, args))
}

func cmdReleaseThings(ts *testscript.TestScript, neg bool, args []string) {
	runThingsCmd(ts, neg, newReleaseThingsCmd(ts, args))
}

func runThingsCmd(ts *testscript.TestScript, neg bool, cmd *exec.Cmd) {
	cmd.Stdout = ts.Stdout()
	err := cmd.Run()
	if neg {
		if err == nil {
			ts.Fatalf("expected failure, got success")
		}
		return
	}
	if err != nil {
		ts.Fatalf("unexpected failure: %v", err)
	}
}

func cmdAssertBackupCount(ts *testscript.TestScript, neg bool, args []string) {
	if neg {
		ts.Fatalf("assert-backup-count does not support negation")
	}
	if len(args) != 3 {
		ts.Fatalf("usage: assert-backup-count <db-path> <reason> <count>")
	}
	want, err := strconv.Atoi(args[2])
	if err != nil {
		ts.Fatalf("assert-backup-count: parse count: %v", err)
	}
	dbPath := absScriptPath(ts, args[0])
	files, err := backup.List(filepath.Join(filepath.Dir(dbPath), "backups"))
	if err != nil {
		ts.Fatalf("assert-backup-count: list: %v", err)
	}
	got := 0
	for _, file := range files {
		if string(file.Reason) == args[1] {
			got++
		}
	}
	if got != want {
		ts.Fatalf("assert-backup-count %s: got %d, want %d", args[1], got, want)
	}
}

// cmdSetUpdatedAt moves a test row's timestamp relative to now. It keeps
// time-dependent scripts deterministic without depending on a system sqlite3 binary.
func cmdSetUpdatedAt(ts *testscript.TestScript, neg bool, args []string) {
	if neg {
		ts.Fatalf("set-updated-at does not support negation")
	}
	if len(args) != 2 {
		ts.Fatalf("usage: set-updated-at <thing-id> <offset>")
	}
	offset, err := time.ParseDuration(args[1])
	if err != nil {
		ts.Fatalf("set-updated-at: parse offset: %v", err)
	}

	pool, err := sqlitex.NewPool(
		filepath.Join(ts.Getenv("THINGS_ISOLATED_DIR"), "things.db"),
		sqlitex.PoolOptions{PoolSize: 1},
	)
	if err != nil {
		ts.Fatalf("set-updated-at: open db: %v", err)
	}
	conn, err := pool.Take(context.Background())
	if err != nil {
		_ = pool.Close()
		ts.Fatalf("set-updated-at: take conn: %v", err)
	}
	err = sqlitex.ExecuteTransient(conn, "UPDATE things SET updated_at = ? WHERE id = ?", &sqlitex.ExecOptions{
		Args: []any{time.Now().Add(offset).UnixMilli(), args[0]},
	})
	updated := conn.Changes()
	pool.Put(conn)
	if closeErr := pool.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		ts.Fatalf("set-updated-at: update: %v", err)
	}
	if updated != 1 {
		ts.Fatalf("set-updated-at: updated %d rows, want 1", updated)
	}
}

// cmdStampUserVersion sets PRAGMA user_version on a testscript DB. It is test
// plumbing for schema-negotiation scripts; production code must migrate via db.Open.
func cmdStampUserVersion(ts *testscript.TestScript, neg bool, args []string) {
	if neg {
		ts.Fatalf("stamp-user-version does not support negation")
	}
	if len(args) != 2 {
		ts.Fatalf("usage: stamp-user-version <db-path> <version>")
	}
	version, err := strconv.Atoi(args[1])
	if err != nil {
		ts.Fatalf("stamp-user-version: parse version: %v", err)
	}

	pool, err := sqlitex.NewPool(absScriptPath(ts, args[0]), sqlitex.PoolOptions{PoolSize: 1})
	if err != nil {
		ts.Fatalf("stamp-user-version: open db: %v", err)
	}
	conn, err := pool.Take(context.Background())
	if err != nil {
		_ = pool.Close()
		ts.Fatalf("stamp-user-version: take conn: %v", err)
	}
	err = sqlitex.ExecuteTransient(conn, fmt.Sprintf("PRAGMA user_version = %d", version), nil)
	pool.Put(conn)
	if closeErr := pool.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		ts.Fatalf("stamp-user-version: set user_version: %v", err)
	}
}

func absScriptPath(ts *testscript.TestScript, path string) string {
	if filepath.IsAbs(path) {
		return path
	}
	return ts.MkAbs(path)
}
