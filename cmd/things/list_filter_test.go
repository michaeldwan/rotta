package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

// TestParseListJSONType covers the type filter's parse surface: string or array
// (any-of, like status), and pass-through of an unknown value so the db layer
// owns the enum message.
func TestParseListJSONType(t *testing.T) {
	for _, tc := range []struct {
		name   string
		filter string
		want   []db.Type
	}{
		{"absent", `{"status":"open"}`, nil},
		{"single string", `{"type":"plan"}`, []db.Type{db.TypePlan}},
		{"array", `{"type":["plan","task"]}`, []db.Type{db.TypePlan, db.TypeTask}},
		{"unknown value passes through to the db layer", `{"type":"epic"}`, []db.Type{db.Type("epic")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var params db.ListParams
			require.NoError(t, parseListJSON(tc.filter, &params))
			assert.Equal(t, tc.want, params.Type)
		})
	}
}

func TestParseListJSONTypeRejectsNonString(t *testing.T) {
	var params db.ListParams
	err := parseListJSON(`{"type":7}`, &params)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "type")
}

func TestParseListJSONStale(t *testing.T) {
	for _, tc := range []struct {
		name   string
		filter string
		want   bool
	}{
		{"absent", `{"status":"open"}`, false},
		{"true", `{"stale":true}`, true},
		{"explicit false constrains nothing", `{"stale":false}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var params db.ListParams
			require.NoError(t, parseListJSON(tc.filter, &params))
			assert.Equal(t, tc.want, params.Stale)
		})
	}
}

func TestParseListJSONUnparented(t *testing.T) {
	for _, tc := range []struct {
		name   string
		filter string
		want   bool
	}{
		{"absent", `{"status":"open"}`, false},
		{"true", `{"unparented":true}`, true},
		{"explicit false constrains nothing", `{"unparented":false}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var params db.ListParams
			require.NoError(t, parseListJSON(tc.filter, &params))
			assert.Equal(t, tc.want, params.Unparented)
		})
	}
}

// TestParseListJSONInbox pins the composition the two new keys exist for.
func TestParseListJSONInbox(t *testing.T) {
	var params db.ListParams
	require.NoError(t, parseListJSON(`{"type":["observation"],"unparented":true,"stale":true}`, &params))
	assert.Equal(t, []db.Type{db.TypeObservation}, params.Type)
	assert.True(t, params.Unparented)
	assert.True(t, params.Stale)
}

func TestParseListJSONRejectsUnknownKey(t *testing.T) {
	var params db.ListParams
	err := parseListJSON(`{"unparent":true}`, &params)
	require.Error(t, err)
}
