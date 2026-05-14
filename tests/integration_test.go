package tests

import (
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
			bin, err := thingsPath()
			if err != nil {
				return err
			}
			env.Setenv("THINGS_BIN", bin)
			return nil
		},
		Cmds: map[string]func(ts *testscript.TestScript, neg bool, args []string){
			"things": cmdThings,
		},
	})
}

func cmdThings(ts *testscript.TestScript, neg bool, args []string) {
	bin, err := thingsPath()
	if err != nil {
		ts.Fatalf("things binary: %v", err)
	}

	cmd := exec.Command(bin, args...)
	cmd.Dir = ts.Getenv("WORK")
	cmd.Stdout = ts.Stdout()
	cmd.Stderr = ts.Stderr()
	// Forward env vars relevant to things and provenance detection.
	// PATH is forwarded so the binary can shell out to git.
	passthrough := []string{
		"HOME", "PATH", "THINGS_DB", "THINGS_BIN",
		"THINGS_ACTOR", "USER", "AI_AGENT", "CLAUDECODE",
	}
	for _, k := range passthrough {
		if v := ts.Getenv(k); v != "" {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
	}

	err = cmd.Run()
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
