package project

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNormalizeRemote(t *testing.T) {
	cases := map[string]string{
		"git@github.com:michaeldwan/agent-tasks.git":       "github.com/michaeldwan/agent-tasks",
		"git@github.com:michaeldwan/agent-tasks":           "github.com/michaeldwan/agent-tasks",
		"https://github.com/michaeldwan/agent-tasks.git":   "github.com/michaeldwan/agent-tasks",
		"https://github.com/michaeldwan/agent-tasks":       "github.com/michaeldwan/agent-tasks",
		"ssh://git@github.com/michaeldwan/agent-tasks.git": "github.com/michaeldwan/agent-tasks",
		"ssh://git@github.com:22/michaeldwan/repo.git":     "github.com/michaeldwan/repo",
		"https://user@gitlab.com/group/sub/proj.git":       "gitlab.com/group/sub/proj",
		// host case is normalized; path case is preserved.
		"git@GitHub.com:Michael/Repo.git": "github.com/Michael/Repo",
		// idempotent on canonical / opaque values.
		"github.com/michaeldwan/agent-tasks": "github.com/michaeldwan/agent-tasks",
		"my-notes":                           "my-notes",
		"":                                   "",
	}
	for in, want := range cases {
		assert.Equal(t, want, NormalizeRemote(in), "NormalizeRemote(%q)", in)
	}
}

func TestNormalizeRemoteIdempotent(t *testing.T) {
	for _, in := range []string{
		"git@github.com:michaeldwan/agent-tasks.git",
		"https://github.com/michaeldwan/agent-tasks.git",
		"ssh://git@github.com:22/x/y.git",
		"opaque-project",
	} {
		once := NormalizeRemote(in)
		assert.Equal(t, once, NormalizeRemote(once), "second pass changed %q", in)
	}
}

// envStub builds an Env whose getenv/getwd/runGit are driven by fixtures.
func envStub(env map[string]string, cwd string, remote string, remoteErr error) Env {
	return Env{
		Getenv: func(k string) string { return env[k] },
		Getwd:  func() (string, error) { return cwd, nil },
		RunGit: func(args ...string) (string, error) {
			if remoteErr != nil {
				return "", remoteErr
			}
			return remote, nil
		},
	}
}

func TestResolveEnvWins(t *testing.T) {
	e := envStub(map[string]string{EnvVar: "git@github.com:acme/widgets.git"}, "/tmp", "git@github.com:other/repo.git", nil)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, "github.com/acme/widgets", r.Project)
	assert.Equal(t, "env", r.Source)
}

func TestResolveConfigWalkUp(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(root, ConfigFileName), []byte("project = \"notes-vault\"\n"), 0o644))
	sub := filepath.Join(root, "a", "b", "c")
	require.NoError(t, os.MkdirAll(sub, 0o755))

	// No env, no remote: config found by walking up wins.
	e := envStub(map[string]string{}, sub, "", assert.AnError)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, "notes-vault", r.Project)
	assert.Equal(t, "config", r.Source)
}

func TestResolveConfigBeforeRemote(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(root, ConfigFileName), []byte("project = \"from-config\"\n"), 0o644))
	e := envStub(map[string]string{}, root, "git@github.com:acme/widgets.git", nil)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, "from-config", r.Project, "config must take precedence over remote")
}

func TestResolveRemoteFallback(t *testing.T) {
	e := envStub(map[string]string{}, t.TempDir(), "git@github.com:acme/widgets.git", nil)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, "github.com/acme/widgets", r.Project)
	assert.Equal(t, "remote", r.Source)
}

func TestResolveUnresolvedIsLoud(t *testing.T) {
	e := envStub(map[string]string{}, t.TempDir(), "", assert.AnError)
	_, err := Resolve(e)
	require.ErrorIs(t, err, ErrUnresolved)
}

func TestResolveMalformedConfigIsHardError(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(root, ConfigFileName), []byte("backend = \"git\"\n"), 0o644))
	// A present-but-broken boundary must error, not fall through to remote.
	e := envStub(map[string]string{}, root, "git@github.com:acme/widgets.git", nil)
	_, err := Resolve(e)
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrUnresolved)
	assert.Contains(t, err.Error(), "unknown key")
}

func TestReadConfigProjectRejections(t *testing.T) {
	dir := t.TempDir()
	write := func(body string) string {
		p := filepath.Join(dir, ConfigFileName)
		require.NoError(t, os.WriteFile(p, []byte(body), 0o644))
		return p
	}

	_, err := readConfigProject(write("[project]\nname = \"x\"\n"))
	assert.ErrorContains(t, err, "no sections")

	_, err = readConfigProject(write("project = \"\"\n"))
	assert.ErrorContains(t, err, "non-empty")

	_, err = readConfigProject(write("# only a comment\n"))
	assert.ErrorContains(t, err, "required")

	p, err := readConfigProject(write("# a project file\nproject = \"vault\"\n"))
	require.NoError(t, err)
	assert.Equal(t, "vault", p)
}
