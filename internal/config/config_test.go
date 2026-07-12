package config

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLoad_NotFound(t *testing.T) {
	dir := t.TempDir()
	_, err := Load(filepath.Join(dir, FileName))
	assert.ErrorIs(t, err, ErrNotFound)
}

func TestLoad_Empty(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, FileName), []byte("{}"), 0o600))

	c, err := Load(filepath.Join(dir, FileName))
	require.NoError(t, err)
	assert.NotNil(t, c)
}

func TestLoad_UnknownFieldRejected(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, FileName), []byte(`{"remotes":[]}`), 0o600))

	_, err := Load(filepath.Join(dir, FileName))
	require.Error(t, err, "strict parse rejects unknown fields")
}

func TestSaveLoadRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	require.NoError(t, (&Config{}).Save(path))

	c, err := Load(path)
	require.NoError(t, err)
	assert.NotNil(t, c)
}
