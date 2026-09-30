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

func TestLoad_ModelsAndHooks(t *testing.T) {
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
	require.NoError(t, os.WriteFile(path, []byte(`{
		"models": {
			"small": "small-model",
			"standard": ""
		},
		"hooks": {
			"after_task": "global task prompt"
		},
		"harness": {
			"pi": {
				"models": {"large": "pi-large-model"},
				"hooks": {"after_run": "pi run prompt"}
			}
		}
	}`), 0o600))

	actual, err := Load(path)
	require.NoError(t, err)
	assert.Equal(t, expected, actual)
}

func TestLoad_OwnerAndProjects(t *testing.T) {
	c, err := parse([]byte(`{
		"owner": "md",
		"projects": {
			"things": ["git:github.com/michaeldwan/things", "project:agent-tasks"],
			"blog-site": ["path:/Users/md/src/blog"]
		}
	}`))
	require.NoError(t, err)
	assert.Equal(t, "md", c.Owner)
	assert.Equal(t, map[string][]string{
		"things":      {"git:github.com/michaeldwan/things", "project:agent-tasks"},
		"blog-site": {"path:/Users/md/src/blog"},
	}, c.Projects)
}

func TestLoad_InvalidOwnerOrProjectsRejected(t *testing.T) {
	tests := []struct {
		name string
		data string
		want string
	}{
		{name: "owner api is reserved", data: `{"owner":"api"}`, want: `owner "api" is reserved`},
		{name: "owner _ is reserved", data: `{"owner":"_"}`, want: `owner "_" is reserved`},
		{name: "owner with slash", data: `{"owner":"m/d"}`, want: `owner "m/d" contains '/'`},
		{name: "project name with space", data: `{"projects":{"my things":["project:x"]}}`, want: `name "my things" contains ' '`},
		{name: "project name ..", data: `{"projects":{"..":["project:x"]}}`, want: `not a usable path segment`},
		{name: "project with no scopes", data: `{"projects":{"things":[]}}`, want: "projects.things: needs at least one scope id"},
		{name: "untyped scope id", data: `{"projects":{"things":["github.com/michaeldwan/things"]}}`, want: `"github.com/michaeldwan/things" is not a scope id`},
		{name: "unknown scope kind", data: `{"projects":{"things":["repo:things"]}}`, want: `"repo:things" is not a scope id`},
		{name: "empty scope value", data: `{"projects":{"things":["project:"]}}`, want: `"project:" is not a scope id`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := parse([]byte(tt.data))
			require.Error(t, err)
			assert.Contains(t, err.Error(), tt.want)
		})
	}
}

func TestResolveOwner(t *testing.T) {
	owner, err := Config{Owner: "md"}.ResolveOwner("someone-else")
	require.NoError(t, err)
	assert.Equal(t, "md", owner, "a configured owner wins over $USER")

	owner, err = Config{}.ResolveOwner("md")
	require.NoError(t, err)
	assert.Equal(t, "md", owner, "an unset owner defaults to $USER")

	_, err = Config{}.ResolveOwner("")
	require.Error(t, err)
	assert.Contains(t, err.Error(), `set "owner" in config.json`)

	_, err = Config{}.ResolveOwner("api")
	require.Error(t, err, "a $USER that collides with /api can't be the owner")
}
