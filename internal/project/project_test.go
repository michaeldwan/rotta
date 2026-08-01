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
		"git@github.com:michaeldwan/things.git":        "github.com/michaeldwan/things",
		"git@github.com:michaeldwan/things":            "github.com/michaeldwan/things",
		"https://github.com/michaeldwan/things.git":    "github.com/michaeldwan/things",
		"https://github.com/michaeldwan/things":        "github.com/michaeldwan/things",
		"ssh://git@github.com/michaeldwan/things.git":  "github.com/michaeldwan/things",
		"ssh://git@github.com:22/michaeldwan/repo.git": "github.com/michaeldwan/repo",
		"https://user@gitlab.com/group/sub/proj.git":   "gitlab.com/group/sub/proj",
		// host case is normalized; path case is preserved.
		"git@GitHub.com:Michael/Repo.git": "github.com/Michael/Repo",
		// idempotent on canonical / opaque values.
		"github.com/michaeldwan/things": "github.com/michaeldwan/things",
		"my-notes":                      "my-notes",
		"":                              "",
	}
	for in, want := range cases {
		assert.Equal(t, want, NormalizeRemote(in), "NormalizeRemote(%q)", in)
	}
}

func TestNormalizeRemoteIdempotent(t *testing.T) {
	for _, in := range []string{
		"git@github.com:michaeldwan/things.git",
		"https://github.com/michaeldwan/things.git",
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

func TestClassify(t *testing.T) {
	cases := map[string]Scope{
		// leading '/' -> path (checked before the contains-'/' branch).
		"/Users/md/notes":               {Kind: KindPath, Value: "/Users/md/notes"},
		"/":                             {Kind: KindPath, Value: "/"},
		"github.com/michaeldwan/things": {Kind: KindGit, Value: "github.com/michaeldwan/things"},
		"my-notes":                      {Kind: KindProject, Value: "my-notes"},
	}
	for in, want := range cases {
		got := Classify(in)
		assert.Equal(t, want, got, "Classify(%q)", in)
		assert.Equal(t, string(want.Kind)+":"+in, got.ID(), "ID for %q", in)
	}
}

func TestParseID(t *testing.T) {
	// Known kind prefixes round-trip; the value after the colon is kept verbatim
	// (a git remote keeps its slashes, not re-split).
	typed := map[string]Scope{
		"git:github.com/michaeldwan/things": {Kind: KindGit, Value: "github.com/michaeldwan/things"},
		"project:alpha":                     {Kind: KindProject, Value: "alpha"},
		"path:/Users/md/notes":              {Kind: KindPath, Value: "/Users/md/notes"},
	}
	for in, want := range typed {
		got, ok := ParseID(in)
		require.True(t, ok, "ParseID(%q) should recognize a typed id", in)
		assert.Equal(t, want, got, "ParseID(%q)", in)
		assert.Equal(t, in, got.ID(), "round-trip %q", in)
	}

	// Bare values and unknown prefixes are not typed ids — the caller classifies.
	for _, in := range []string{"alpha", "github.com/x/y", "jira:PROJ-1", ""} {
		_, ok := ParseID(in)
		assert.False(t, ok, "ParseID(%q) should not be a typed id", in)
	}
}

// TestResolveScopeArg pins the --project normalization path reused by scope
// commands: typed ids are kept verbatim and bare values are normalized and
// classified.
func TestResolveScopeArg(t *testing.T) {
	cases := map[string]string{
		"project:alpha":                       "project:alpha",
		"git:github.com/michaeldwan/things":   "git:github.com/michaeldwan/things",
		"git@github.com:acme/widgets.git":     "git:github.com/acme/widgets",
		"https://github.com/acme/widgets.git": "git:github.com/acme/widgets",
		"/Users/md/notes":                     "path:/Users/md/notes",
		"my-vault":                            "project:my-vault",
	}
	for in, want := range cases {
		assert.Equal(t, want, ResolveScopeArg(in), "ResolveScopeArg(%q)", in)
	}
}

// TestResolveScopeArgPreservesTypedWhitespace proves that typed kind:value ids
// keep internal or trailing whitespace in their value; only bare values are
// trimmed before classification.
func TestResolveScopeArgPreservesTypedWhitespace(t *testing.T) {
	cases := map[string]string{
		"project:foo ":    "project:foo ",
		"project:foo bar": "project:foo bar",
		"path:/tmp/dir ":  "path:/tmp/dir ",
		"my-vault ":       "project:my-vault",
		" my-vault ":      "project:my-vault",
	}
	for in, want := range cases {
		assert.Equal(t, want, ResolveScopeArg(in), "ResolveScopeArg(%q)", in)
	}
}

// TestResolveEnvPinGitShaped: THINGS_PROJECT holding a git-shaped value pins
// exactly one git scope and does not union the detected remote.
func TestResolveEnvPinGitShaped(t *testing.T) {
	e := envStub(map[string]string{EnvVar: "git@github.com:acme/widgets.git"}, "/tmp", "git@github.com:other/repo.git", nil)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, []string{"git:github.com/acme/widgets"}, r.IDs())
}

// TestResolveEnvPinNameShaped: a name-shaped THINGS_PROJECT pins one project
// scope, exclusively, even with a remote present.
func TestResolveEnvPinNameShaped(t *testing.T) {
	e := envStub(map[string]string{EnvVar: "my-vault"}, "/tmp", "git@github.com:other/repo.git", nil)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:my-vault"}, r.IDs())
}

// TestResolveEnvPinTyped: an already-typed kind:value THINGS_PROJECT id is
// preserved verbatim, matching how --project accepts the same printed id.
func TestResolveEnvPinTyped(t *testing.T) {
	cases := map[string][]string{
		"project:notes-vault":               {"project:notes-vault"},
		"git:github.com/michaeldwan/things": {"git:github.com/michaeldwan/things"},
		"path:/Users/md/notes":              {"path:/Users/md/notes"},
		"project:foo ":                      {"project:foo "},
		"project:foo bar":                   {"project:foo bar"},
	}
	for in, want := range cases {
		e := envStub(map[string]string{EnvVar: in}, "/tmp", "git@github.com:other/repo.git", nil)
		r, err := Resolve(e)
		require.NoError(t, err, "Resolve with THINGS_PROJECT=%q", in)
		assert.Equal(t, want, r.IDs(), "Resolve with THINGS_PROJECT=%q", in)
	}
}

// TestResolveConfigOnly: config name resolves, no remote -> one project scope.
func TestResolveConfigOnly(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(root, ConfigFileName), []byte("project = \"notes-vault\"\n"), 0o644))
	sub := filepath.Join(root, "a", "b", "c")
	require.NoError(t, os.MkdirAll(sub, 0o755))

	e := envStub(map[string]string{}, sub, "", assert.AnError)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:notes-vault"}, r.IDs())
}

// TestResolveRemoteOnly: no config, remote resolves -> one git scope.
func TestResolveRemoteOnly(t *testing.T) {
	e := envStub(map[string]string{}, t.TempDir(), "git@github.com:acme/widgets.git", nil)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, []string{"git:github.com/acme/widgets"}, r.IDs())
}

// TestResolveConfigRemoteUnion: both config and remote resolve -> the union,
// project scope first (config probed first), git scope second.
func TestResolveConfigRemoteUnion(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(root, ConfigFileName), []byte("project = \"from-config\"\n"), 0o644))
	e := envStub(map[string]string{}, root, "git@github.com:acme/widgets.git", nil)
	r, err := Resolve(e)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:from-config", "git:github.com/acme/widgets"}, r.IDs())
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
