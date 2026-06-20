// Package repoenv is the single home for reading local git/repo and OS context
// behind injectable hooks. Both project resolution and provenance detection
// probe the same things (env vars, cwd, `git` output), so the wiring lives here
// once instead of being mirrored per-package.
package repoenv

import (
	"os"
	"os/exec"
	"strings"
)

// Env holds injectable dependencies. Nil fields default to real
// implementations, so the zero value (Env{}) talks to the real OS and git.
type Env struct {
	Getenv func(string) string
	Getwd  func() (string, error)
	RunGit func(args ...string) (string, error)
}

// LookupEnv reads an environment variable through the injected hook, falling
// back to os.Getenv.
func (e Env) LookupEnv(k string) string {
	if e.Getenv != nil {
		return e.Getenv(k)
	}
	return os.Getenv(k)
}

// WorkDir returns the working directory through the injected hook, falling back
// to os.Getwd.
func (e Env) WorkDir() (string, error) {
	if e.Getwd != nil {
		return e.Getwd()
	}
	return os.Getwd()
}

// Git runs a git subcommand through the injected hook, falling back to invoking
// the real `git` binary and returning its trimmed stdout.
func (e Env) Git(args ...string) (string, error) {
	if e.RunGit != nil {
		return e.RunGit(args...)
	}
	out, err := exec.Command("git", args...).Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}
