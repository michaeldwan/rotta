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

// stampProvenanceScope encodes a load-bearing policy shared by new/apply/comment,
// so its branches are pinned here directly rather than only transitively through
// the integration scripts.

func TestStampProvenanceScope_StampsResolvedProjectAndMergesProv(t *testing.T) {
	params := &db.CreateParams{}
	prov := map[string]json.RawMessage{"git_remote": json.RawMessage(`"git@example:repo"`)}

	err := stampProvenanceScope(params, prov, project.Resolution{Project: "repo"}, nil)
	require.NoError(t, err)

	assert.JSONEq(t, `"git@example:repo"`, string(params.Properties["git_remote"]), "detected provenance is merged in")
	assert.JSONEq(t, `["repo"]`, string(params.Properties["scope"]), "resolved project is stamped as a single-element scope array")
}

func TestStampProvenanceScope_CallerSuppliedScopeWins(t *testing.T) {
	params := &db.CreateParams{Properties: map[string]json.RawMessage{"scope": json.RawMessage(`["mine"]`)}}

	// resolveErr is set, but it must be ignored because the caller already
	// supplied a scope — the unresolved-project gate only fires when we would
	// otherwise have to guess.
	err := stampProvenanceScope(params, nil, project.Resolution{}, errors.New("unresolved"))
	require.NoError(t, err)

	assert.JSONEq(t, `["mine"]`, string(params.Properties["scope"]), "a caller-supplied scope is never overwritten")
}

func TestStampProvenanceScope_CallerPropertyWinsOverDetected(t *testing.T) {
	params := &db.CreateParams{Properties: map[string]json.RawMessage{
		"git_remote": json.RawMessage(`"caller"`),
		"scope":      json.RawMessage(`["x"]`),
	}}
	prov := map[string]json.RawMessage{"git_remote": json.RawMessage(`"detected"`)}

	err := stampProvenanceScope(params, prov, project.Resolution{Project: "x"}, nil)
	require.NoError(t, err)

	assert.JSONEq(t, `"caller"`, string(params.Properties["git_remote"]), "a caller-set property is not clobbered by detected provenance")
}

func TestStampProvenanceScope_UnresolvedProjectIsLoudWhenNoScope(t *testing.T) {
	params := &db.CreateParams{}
	sentinel := errors.New("cannot resolve project")

	err := stampProvenanceScope(params, nil, project.Resolution{}, sentinel)
	require.Error(t, err)
	assert.ErrorIs(t, err, sentinel, "an unresolved project is surfaced, never guessed")

	_, set := params.Properties["scope"]
	assert.False(t, set, "scope must not be stamped when the project is unresolved")
}
