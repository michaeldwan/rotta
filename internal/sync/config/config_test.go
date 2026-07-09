package config

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// writeJSON writes content to dir/config.json for test purposes.
func writeJSON(t *testing.T, dir, content string) {
	t.Helper()
	require.NoError(t, os.WriteFile(filepath.Join(dir, FileName), []byte(content), 0o600))
}

func TestLoad_ValidMinimal(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"https://example.com/repo.git"}]}`)

	c, err := Load(filepath.Join(dir, FileName))
	require.NoError(t, err)
	require.Len(t, c.Remotes, 1)
	assert.Equal(t, "default", c.Remotes[0].Name)
	assert.Equal(t, "https://example.com/repo.git", c.Remotes[0].Remote)
	assert.Equal(t, "main", c.Remotes[0].Branch, "branch defaults to main when omitted")
}

func TestLoad_ValidMultiRemoteWithFilters(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[
		{"name":"default","remote":"git@github.com:me/things.git","branch":"main"},
		{"name":"work-project","remote":"git@github.com:team/p.git","branch":"prod","filters":[{"scope":"git:github.com/team/project"}]}
	]}`)

	c, err := Load(filepath.Join(dir, FileName))
	require.NoError(t, err)
	require.Len(t, c.Remotes, 2)
	assert.Empty(t, c.Remotes[0].Filters, "unfiltered remote has no filters")
	require.Len(t, c.Remotes[1].Filters, 1)
	assert.Equal(t, "git:github.com/team/project", c.Remotes[1].Filters[0].Scope)
	assert.Equal(t, "prod", c.Remotes[1].Branch)
}

func TestLoad_NotFound(t *testing.T) {
	dir := t.TempDir()
	_, err := Load(filepath.Join(dir, FileName))
	assert.ErrorIs(t, err, ErrNotFound)
}

func TestLoad_NoRemotes(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[]}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "at least one remote")
}

func TestLoad_DuplicateName(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[
		{"name":"dup","remote":"a"},
		{"name":"dup","remote":"b"}
	]}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "duplicate remote name")
}

func TestLoad_InvalidName(t *testing.T) {
	for _, name := range []string{"has space", "has/slash", "", "weird!"} {
		dir := t.TempDir()
		writeJSON(t, dir, `{"remotes":[{"name":"`+name+`","remote":"a"}]}`)

		_, err := Load(filepath.Join(dir, FileName))
		require.Error(t, err, "name %q should be rejected", name)
		assert.Contains(t, err.Error(), "invalid")
	}
}

func TestLoad_MissingRemoteURL(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default"}]}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "remote URL is required")
}

func TestLoad_UnknownTopLevelField(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"a"}],"backend":"git"}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "backend")
}

func TestLoad_UnknownRemoteField(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"a","timeout":"30s"}]}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "timeout")
}

func TestLoad_UnknownFilterType(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"a","filters":[{"label":"x"}]}]}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err, "unknown filter field rejected by DisallowUnknownFields")
	assert.Contains(t, err.Error(), "label")
}

func TestLoad_EmptyFilter(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"a","filters":[{}]}]}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err, "filter with no recognized match type rejected")
	assert.Contains(t, err.Error(), "no recognized match type")
}

// Wildcard, plain literal, and literal-with-brackets scopes are all accepted.
// Only `*`/`?` are wildcards, so a filter with neither is an exact match and a
// bracket or backslash is a literal character, not a rejected pattern — existing
// configs load unchanged.
func TestValidate_AcceptsWildcardAndLiteral(t *testing.T) {
	r := Remote{
		Name:   "work",
		Remote: "git@github.com:team/p.git",
		Filters: []Filter{
			{Scope: "git:github.com/work/*"},
			{Scope: "git:github.com/work/api"},
			{Scope: "project:acme-?"},
			{Scope: "project:[Draft]"}, // brackets are literal, not a char class
		},
	}
	require.NoError(t, r.Validate())
}

// An unclosed `[` is not a malformed pattern — brackets are literal — so a filter
// containing one is accepted, at both Remote.Validate directly and config.Load.
func TestValidate_AcceptsLiteralBracketScope(t *testing.T) {
	r := Remote{
		Name:    "work",
		Remote:  "git@github.com:team/p.git",
		Filters: []Filter{{Scope: "git:github.com/work/["}},
	}
	require.NoError(t, r.Validate(), "unclosed [ is a literal scope, not a rejected pattern")

	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"work","remote":"a","filters":[{"scope":"git:github.com/work/["}]}]}`)
	_, loadErr := Load(filepath.Join(dir, FileName))
	require.NoError(t, loadErr, "literal bracket scope accepted at config.Load")
}

// Two remote names differing only in case are a duplicate: the name becomes the
// sync-<name>.git path, and on a case-insensitive filesystem they collide on one
// bare repo, so the config must reject them rather than silently share history.
func TestLoad_DuplicateNameCaseInsensitive(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[
		{"name":"Work","remote":"a"},
		{"name":"work","remote":"b"}
	]}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "duplicate remote name")
}

func TestValidateTransport(t *testing.T) {
	cases := []struct {
		url    string
		reject bool
	}{
		// Allowed scheme:// forms.
		{"https://example.com/repo.git", false},
		{"http://example.com/repo.git", false},
		{"git://example.com/repo.git", false},
		{"ssh://git@example.com/repo.git", false},
		{"file:///srv/remote.git", false},
		{"SSH://git@example.com/repo.git", false}, // scheme match is case-insensitive
		// scp-like ssh (single colon) and bare local paths.
		{"git@github.com:me/things.git", false},
		{"github.com:me/things.git", false},
		{"/abs/path/remote.git", false},
		{"./relative/remote.git", false},
		{"remote.git", false},
		// A leading-`-` URL classifies as a bare path here (allowed); the `--`
		// separator in gitengine.CheckRemote is the layer that stops git from
		// parsing it as a flag.
		{"-oProxyCommand=x", false},
		// A bare local path may legitimately contain `::` after the first `/`;
		// only a `::` before the first `/` is a remote-helper invocation.
		{"/srv/git/weird::name.git", false},
		// Rejected: git remote-helper transports (a `::` before the first `/`).
		{"ext::sh -c 'touch pwned'", true},
		{"fd::7", true},
		{"foo::whatever", true},
		// Digit-first helper names: git accepts them (git-remote-9ext), so the
		// denylist must too — a fixed alpha-first grammar would let this bypass.
		{"9ext::sh -c 'touch pwned'", true},
		{"1::x", true},
		// Rejected: unknown scheme.
		{"ftp://example.com/repo.git", true},
		{"rsync://example.com/repo.git", true},
		{"javascript://alert", true},
		{"://noscheme", true},
	}
	for _, tc := range cases {
		t.Run(tc.url, func(t *testing.T) {
			err := validateTransport(tc.url)
			if tc.reject {
				assert.Error(t, err, "%q must be rejected", tc.url)
			} else {
				assert.NoError(t, err, "%q must be accepted", tc.url)
			}
		})
	}
}

// TestValidate_RejectsRemoteHelperTransport confirms the transport allowlist is
// wired into Remote.Validate — the shared gate that both `sync setup` and
// config.Load route through — so a hand-edited config.json with an ext:: URL is
// rejected at load time, before any disk or network I/O.
func TestValidate_RejectsRemoteHelperTransport(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"ext::sh -c evil"}]}`)

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err, "an ext:: remote-helper URL must be rejected at load")
	assert.Contains(t, err.Error(), "remote-helper")
}

func TestSaveLoad_RoundTrip(t *testing.T) {
	dir := t.TempDir()
	c := &Config{Remotes: []Remote{
		{Name: "default", Remote: "git@github.com:me/r.git", Branch: "main"},
		{Name: "work", Remote: "git@github.com:team/r.git", Branch: "prod", Filters: []Filter{{Scope: "git:github.com/team/project"}}},
	}}
	require.NoError(t, c.Save(filepath.Join(dir, FileName)))

	got, err := Load(filepath.Join(dir, FileName))
	require.NoError(t, err)
	assert.Equal(t, c, got)
}
