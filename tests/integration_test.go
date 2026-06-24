package tests

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"

	"github.com/rogpeppe/go-internal/testscript"
)

// thingsPath returns the path to the things binary, building it on first call.
// Set THINGS_BIN to skip the build and use a pre-built binary.
var thingsPath = sync.OnceValues(func() (string, error) {
	if p := os.Getenv("THINGS_BIN"); p != "" {
		return p, nil
	}
	bin := filepath.Join(os.TempDir(), "things-test")
	out, err := exec.Command("go", "build", "-o", bin, "../cmd/things").CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("build: %s\n%s", err, out)
	}
	return bin, nil
})

// newThingsCmd builds an exec.Cmd for the things binary with the testscript's
// working directory, stderr, and forwarded env. Callers set Stdout.
// PATH is forwarded so the binary can shell out to git.
func newThingsCmd(ts *testscript.TestScript, args []string) *exec.Cmd {
	bin, err := thingsPath()
	if err != nil {
		ts.Fatalf("things binary: %v", err)
	}
	cmd := exec.Command(bin, args...)
	// Run in the script's current directory (honors `cd`), not the static
	// $WORK root — project resolution walks up from cwd for .things.toml.
	cmd.Dir = ts.MkAbs(".")
	cmd.Stderr = ts.Stderr()
	for _, k := range []string{
		"HOME", "PATH", "THINGS_DB", "THINGS_BIN",
		"THINGS_ACTOR", "USER", "AI_AGENT", "CLAUDECODE",
		"THINGS_HOST", "THINGS_SESSION", "CLAUDE_CODE_SESSION_ID",
		"THINGS_PROJECT",
		"XDG_CONFIG_HOME",
		"GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL",
		"GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
	} {
		if v := ts.Getenv(k); v != "" {
			cmd.Env = append(cmd.Env, k+"="+v)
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
			env.Setenv("THINGS_DB", filepath.Join(env.WorkDir, "test.db"))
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
			"things":    cmdThings,
			"things-id": cmdThingsID,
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

func cmdThings(ts *testscript.TestScript, neg bool, args []string) {
	cmd := newThingsCmd(ts, args)
	cmd.Stdout = ts.Stdout()

	err := cmd.Run()
	if neg {
		if err == nil {
			ts.Fatalf("expected failure, got success")
		}
	} else {
		if err != nil {
			ts.Fatalf("unexpected failure: %v", err)
		}
	}
}
