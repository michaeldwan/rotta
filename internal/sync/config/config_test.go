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

// writeTOML writes content to dir/config.toml (the legacy file) for migration
// tests.
func writeTOML(t *testing.T, dir, content string) {
	t.Helper()
	require.NoError(t, os.WriteFile(filepath.Join(dir, LegacyFileName), []byte(content), 0o600))
}

func TestLoad_ValidMinimal(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"https://example.com/repo.git"}]}`)

	c, err := Load(dir)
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

	c, err := Load(dir)
	require.NoError(t, err)
	require.Len(t, c.Remotes, 2)
	assert.Empty(t, c.Remotes[0].Filters, "unfiltered remote has no filters")
	require.Len(t, c.Remotes[1].Filters, 1)
	assert.Equal(t, "git:github.com/team/project", c.Remotes[1].Filters[0].Scope)
	assert.Equal(t, "prod", c.Remotes[1].Branch)
}

func TestLoad_NotFound(t *testing.T) {
	dir := t.TempDir()
	_, err := Load(dir)
	assert.ErrorIs(t, err, ErrNotFound)
}

func TestLoad_NoRemotes(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[]}`)

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "at least one remote")
}

func TestLoad_DuplicateName(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[
		{"name":"dup","remote":"a"},
		{"name":"dup","remote":"b"}
	]}`)

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "duplicate remote name")
}

func TestLoad_InvalidName(t *testing.T) {
	for _, name := range []string{"has space", "has/slash", "", "weird!"} {
		dir := t.TempDir()
		writeJSON(t, dir, `{"remotes":[{"name":"`+name+`","remote":"a"}]}`)

		_, err := Load(dir)
		require.Error(t, err, "name %q should be rejected", name)
		assert.Contains(t, err.Error(), "invalid")
	}
}

func TestLoad_MissingRemoteURL(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default"}]}`)

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "remote URL is required")
}

func TestLoad_UnknownTopLevelField(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"a"}],"backend":"git"}`)

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "backend")
}

func TestLoad_UnknownRemoteField(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"a","timeout":"30s"}]}`)

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "timeout")
}

func TestLoad_UnknownFilterType(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"a","filters":[{"label":"x"}]}]}`)

	_, err := Load(dir)
	require.Error(t, err, "unknown filter field rejected by DisallowUnknownFields")
	assert.Contains(t, err.Error(), "label")
}

func TestLoad_EmptyFilter(t *testing.T) {
	dir := t.TempDir()
	writeJSON(t, dir, `{"remotes":[{"name":"default","remote":"a","filters":[{}]}]}`)

	_, err := Load(dir)
	require.Error(t, err, "filter with no recognized match type rejected")
	assert.Contains(t, err.Error(), "no recognized match type")
}

func TestSaveLoad_RoundTrip(t *testing.T) {
	dir := t.TempDir()
	c := &Config{Remotes: []Remote{
		{Name: "default", Remote: "git@github.com:me/r.git", Branch: "main"},
		{Name: "work", Remote: "git@github.com:team/r.git", Branch: "prod", Filters: []Filter{{Scope: "git:github.com/team/project"}}},
	}}
	require.NoError(t, c.Save(dir))

	got, err := Load(dir)
	require.NoError(t, err)
	assert.Equal(t, c, got)
}

func TestLoad_MigratesLegacyTOML(t *testing.T) {
	dir := t.TempDir()
	writeTOML(t, dir, "[sync]\nbackend = \"git\"\nremote = \"https://example.com/r.git\"\nbranch = \"dev\"\n")

	c, err := Load(dir)
	require.NoError(t, err)
	require.Len(t, c.Remotes, 1)
	assert.Equal(t, "default", c.Remotes[0].Name)
	assert.Equal(t, "https://example.com/r.git", c.Remotes[0].Remote)
	assert.Equal(t, "dev", c.Remotes[0].Branch)

	// config.json is written; config.toml is left in place as a backup.
	assert.FileExists(t, filepath.Join(dir, FileName))
	assert.FileExists(t, filepath.Join(dir, LegacyFileName))

	// A second load reads config.json and ignores config.toml even if the two
	// disagree.
	writeTOML(t, dir, "[sync]\nremote = \"https://example.com/STALE.git\"\n")
	c2, err := Load(dir)
	require.NoError(t, err)
	assert.Equal(t, "https://example.com/r.git", c2.Remotes[0].Remote, "config.json wins once it exists")
}

func TestLoad_MigrationDefaultsBranch(t *testing.T) {
	dir := t.TempDir()
	writeTOML(t, dir, "[sync]\nremote = \"https://example.com/r.git\"\n")

	c, err := Load(dir)
	require.NoError(t, err)
	assert.Equal(t, "main", c.Remotes[0].Branch)
}

func TestLoad_MigrationMissingRemote(t *testing.T) {
	dir := t.TempDir()
	writeTOML(t, dir, "[sync]\nbranch = \"main\"\n")

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "remote is required")
}
