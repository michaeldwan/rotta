package config

import (
	"fmt"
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

func TestLoad_EmptyObject(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	require.NoError(t, os.WriteFile(path, []byte("{}"), 0o600))

	c, err := Load(path)
	require.NoError(t, err)
	assert.Equal(t, &Config{}, c)
}

func TestLoad_NullIsEmptyConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	require.NoError(t, os.WriteFile(path, []byte("null"), 0o600))

	c, err := Load(path)
	require.NoError(t, err)
	assert.Equal(t, &Config{}, c)
}

func TestLoad_BlankFileRejected(t *testing.T) {
	for _, data := range []string{"", " \n\t"} {
		t.Run(fmt.Sprintf("%q", data), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), FileName)
			require.NoError(t, os.WriteFile(path, []byte(data), 0o600))

			_, err := Load(path)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "config: parse")
		})
	}
}

func TestLoad_UnknownFieldRejected(t *testing.T) {
	tests := []struct {
		name string
		data string
	}{
		{name: "top level", data: `{"unknown":[]}`},
		{name: "mixed retired and current", data: `{"remotes":[],"hooks":{}}`},
		{name: "malformed retired value", data: `{"remotes":"not-an-array"}`},
		{name: "models", data: `{"models":{"medium":"model"}}`},
		{name: "hooks", data: `{"hooks":{"before_task":"prompt"}}`},
		{name: "harness", data: `{"harness":{"pi":{"unknown":true}}}`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), FileName)
			require.NoError(t, os.WriteFile(path, []byte(tt.data), 0o600))

			_, err := Load(path)
			require.Error(t, err, "strict parse rejects unknown fields")
		})
	}
}

func TestLoad_MigratesRetiredSyncOnlyConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	retired := `{"remotes":[
		{"name":"default","remote":"git@example.com:archive.git","branch":"main"},
		{"name":"work","remote":"https://example.com/work.git","filters":[{"scope":"project:work"}]}
	]}`
	require.NoError(t, os.WriteFile(path, []byte(retired), 0o600))

	cfg, err := Load(path)
	require.NoError(t, err)
	assert.Equal(t, &Config{}, cfg)

	data, err := os.ReadFile(path)
	require.NoError(t, err)
	assert.Equal(t, "{}\n", string(data), "the retired sync-only shape is migrated on disk")
}

func TestLoad_RejectsMalformedRetiredSyncConfigWithoutReplacing(t *testing.T) {
	tests := []struct {
		name string
		data string
	}{
		{name: "misspelled branch", data: `{"remotes":[{"name":"default","remote":"a","branche":"main"}]}`},
		{name: "unknown remote field", data: `{"remotes":[{"name":"default","remote":"a","timeout":"30s"}]}`},
		{name: "unknown filter field", data: `{"remotes":[{"name":"default","remote":"a","filters":[{"label":"x"}]}]}`},
		{name: "empty remotes", data: `{"remotes":[]}`},
		{name: "missing name", data: `{"remotes":[{"remote":"a"}]}`},
		{name: "missing remote", data: `{"remotes":[{"name":"default"}]}`},
		{name: "empty filter scope", data: `{"remotes":[{"name":"default","remote":"a","filters":[{"scope":""}]}]}`},
		{name: "invalid name", data: `{"remotes":[{"name":"has/slash","remote":"a"}]}`},
		{name: "duplicate name", data: `{"remotes":[{"name":"Work","remote":"a"},{"name":"work","remote":"b"}]}`},
		{name: "retired remote helper transport", data: `{"remotes":[{"name":"default","remote":"ext::sh -c bad"}]}`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), FileName)
			require.NoError(t, os.WriteFile(path, []byte(tt.data), 0o600))

			_, err := Load(path)
			require.Error(t, err)

			data, readErr := os.ReadFile(path)
			require.NoError(t, readErr)
			assert.Equal(t, tt.data, string(data), "invalid retired config must remain untouched")
		})
	}
}

func TestLoad_RejectsTrailingJSON(t *testing.T) {
	for _, data := range []string{
		`{} {}`,
		"{}\n[]",
		`{"models":{}} true`,
	} {
		t.Run(data, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), FileName)
			require.NoError(t, os.WriteFile(path, []byte(data), 0o600))

			_, err := Load(path)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "trailing JSON value")
		})
	}
}

func TestResolve(t *testing.T) {
	c, err := parse([]byte(`{
		"models": {
			"small": "small-model",
			"standard": "standard-model"
		},
		"hooks": {
			"after_task": "global task prompt",
			"after_run": "global run prompt"
		},
		"harness": {
			"pi": {
				"models": {"standard": ""},
				"hooks": {"after_run": "pi run prompt"}
			}
		}
	}`))
	require.NoError(t, err)

	resolved := c.Resolve("pi")
	require.NotNil(t, resolved.Models.Small)
	require.NotNil(t, resolved.Models.Standard)
	require.NotNil(t, resolved.Hooks.AfterTask)
	require.NotNil(t, resolved.Hooks.AfterRun)
	assert.Equal(t, "small-model", *resolved.Models.Small)
	assert.Empty(t, *resolved.Models.Standard, "an explicit empty override remains set")
	assert.Nil(t, resolved.Models.Large)
	assert.Equal(t, "global task prompt", *resolved.Hooks.AfterTask)
	assert.Equal(t, "pi run prompt", *resolved.Hooks.AfterRun)
}

func TestResolve_AbsentValuesUnset(t *testing.T) {
	resolved := (Config{}).Resolve("pi")

	assert.Nil(t, resolved.Models.Small)
	assert.Nil(t, resolved.Models.Standard)
	assert.Nil(t, resolved.Models.Large)
	assert.Nil(t, resolved.Hooks.AfterTask)
	assert.Nil(t, resolved.Hooks.AfterRun)
}

func TestSave_Empty(t *testing.T) {
	path := filepath.Join(t.TempDir(), FileName)
	require.NoError(t, (&Config{}).Save(path))

	data, err := os.ReadFile(path)
	require.NoError(t, err)
	assert.Equal(t, "{}\n", string(data))
}

func TestSaveLoadRoundTrip(t *testing.T) {
	small := "small-model"
	empty := ""
	afterTask := "global task prompt"
	large := "pi-large-model"
	afterRun := "pi run prompt"
	expected := &Config{
		Models: Models{
			Small:    &small,
			Standard: &empty,
		},
		Hooks: Hooks{
			AfterTask: &afterTask,
		},
		Harness: map[string]HarnessConfig{
			"pi": {
				Models: Models{Large: &large},
				Hooks:  Hooks{AfterRun: &afterRun},
			},
		},
	}
	path := filepath.Join(t.TempDir(), FileName)
	require.NoError(t, expected.Save(path))

	actual, err := Load(path)
	require.NoError(t, err)
	assert.Equal(t, expected, actual)
}
