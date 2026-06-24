package main

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
)

// stampProvenanceScope encodes a load-bearing policy shared by new/apply, so its
// branches are pinned here directly rather than only transitively through the
// integration scripts.

func TestStampProvenanceScope_StampsResolvedProjectAndMergesProv(t *testing.T) {
	params := &db.CreateParams{}
	prov := map[string]json.RawMessage{"git_remote": json.RawMessage(`"git@example:repo"`)}

	resolved := project.Resolution{Scopes: []project.Scope{{Kind: project.KindProject, Value: "repo"}}}
	err := stampProvenanceScope(params, prov, resolved, nil)
	require.NoError(t, err)

	assert.JSONEq(t, `"git@example:repo"`, string(params.Properties["git_remote"]), "detected provenance is merged in")
	assert.Equal(t, []string{"project:repo"}, params.Scopes, "the resolved scope is stamped onto the Scopes column field as a typed kind:value id")
}

func TestStampProvenanceScope_CallerSuppliedScopeWins(t *testing.T) {
	params := &db.CreateParams{Scopes: []string{"mine"}}

	// resolveErr is set, but it must be ignored because the caller already
	// supplied a scope — the unresolved-project gate only fires when we would
	// otherwise have to guess.
	err := stampProvenanceScope(params, nil, project.Resolution{}, errors.New("unresolved"))
	require.NoError(t, err)

	assert.Equal(t, []string{"mine"}, params.Scopes, "a caller-supplied scope is never overwritten")
}

func TestStampProvenanceScope_CallerPropertyWinsOverDetected(t *testing.T) {
	params := &db.CreateParams{
		Scopes:     []string{"x"},
		Properties: map[string]json.RawMessage{"git_remote": json.RawMessage(`"caller"`)},
	}
	prov := map[string]json.RawMessage{"git_remote": json.RawMessage(`"detected"`)}

	resolved := project.Resolution{Scopes: []project.Scope{{Kind: project.KindProject, Value: "y"}}}
	err := stampProvenanceScope(params, prov, resolved, nil)
	require.NoError(t, err)

	assert.JSONEq(t, `"caller"`, string(params.Properties["git_remote"]), "a caller-set property is not clobbered by detected provenance")
	assert.Equal(t, []string{"x"}, params.Scopes, "a caller-supplied scope set is not clobbered by the resolved project")
}

func TestStampProvenanceScope_UnionStampsEveryScope(t *testing.T) {
	params := &db.CreateParams{}
	resolved := project.Resolution{Scopes: []project.Scope{
		{Kind: project.KindProject, Value: "from-config"},
		{Kind: project.KindGit, Value: "github.com/acme/widgets"},
	}}

	err := stampProvenanceScope(params, nil, resolved, nil)
	require.NoError(t, err)

	assert.Equal(t, []string{"project:from-config", "git:github.com/acme/widgets"},
		params.Scopes, "a unioned resolution stamps every scope id")
}

func TestStampProvenanceScope_UnresolvedProjectIsLoudWhenNoScope(t *testing.T) {
	params := &db.CreateParams{}
	sentinel := errors.New("cannot resolve project")

	err := stampProvenanceScope(params, nil, project.Resolution{}, sentinel)
	require.Error(t, err)
	assert.ErrorIs(t, err, sentinel, "an unresolved project is surfaced, never guessed")

	assert.Empty(t, params.Scopes, "scope must not be stamped when the project is unresolved")
}
