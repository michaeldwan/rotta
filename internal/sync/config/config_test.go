package config

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// writeConfig writes content to dir/config.toml for test purposes.
func writeConfig(t *testing.T, dir, content string) {
	t.Helper()
	require.NoError(t, os.WriteFile(filepath.Join(dir, FileName), []byte(content), 0o600))
}

func TestLoad_ValidMinimal(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "[sync]\nremote = \"https://example.com/repo.git\"\n")

	c, err := Load(dir)
	require.NoError(t, err)
	assert.Equal(t, "https://example.com/repo.git", c.Remote)
	assert.Equal(t, "git", c.Backend, "backend defaults to git when omitted")
	assert.Equal(t, "main", c.Branch, "branch defaults to main when omitted")
}

func TestLoad_ValidAllFields(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "[sync]\nbackend = \"git\"\nremote = \"git@github.com:org/repo.git\"\nbranch = \"production\"\n")

	c, err := Load(dir)
	require.NoError(t, err)
	assert.Equal(t, "git", c.Backend)
	assert.Equal(t, "git@github.com:org/repo.git", c.Remote)
	assert.Equal(t, "production", c.Branch)
}

func TestLoad_NotFound(t *testing.T) {
	dir := t.TempDir()
	_, err := Load(dir)
	assert.ErrorIs(t, err, ErrNotFound)
}

func TestLoad_MissingRemote(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "[sync]\nbranch = \"main\"\n")

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "remote is required")
}

func TestLoad_UnknownKey(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "[sync]\nremote = \"https://example.com/r.git\"\ntimeout = \"30s\"\n")

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown key")
	assert.Contains(t, err.Error(), "timeout")
}

func TestLoad_UnknownSection(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "[other]\nremote = \"https://example.com/r.git\"\n")

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown section")
}

func TestLoad_MalformedLine(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "[sync]\nremote https://example.com/r.git\n")

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "no '='")
}

func TestLoad_UnsupportedBackend(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "[sync]\nbackend = \"s3\"\nremote = \"https://example.com/r.git\"\n")

	_, err := Load(dir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "not supported")
}

func TestLoad_WhitespaceAndComments(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "# This is a comment\n\n[sync]\n# another comment\nremote = \"https://example.com/r.git\"\n\nbranch = \"dev\"\n")

	c, err := Load(dir)
	require.NoError(t, err, "blank lines and comments should be skipped")
	assert.Equal(t, "https://example.com/r.git", c.Remote)
	assert.Equal(t, "dev", c.Branch)
}
