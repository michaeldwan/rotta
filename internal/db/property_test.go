package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSetGetProperty(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "t"})
	require.NoError(t, err, "CreateThing")

	require.NoError(t, SetProperty(conn, thing.ID, "type", json.RawMessage(`"task"`)), "SetProperty")

	props, err := GetProperties(conn, thing.ID)
	require.NoError(t, err, "GetProperties")
	assert.Equal(t, `"task"`, string(props["type"]))
}

func TestSetPropertyOverwrites(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "t"})

	require.NoError(t, SetProperty(conn, thing.ID, "priority", json.RawMessage(`"low"`)), "SetProperty")
	require.NoError(t, SetProperty(conn, thing.ID, "priority", json.RawMessage(`"high"`)), "SetProperty overwrite")
	props, _ := GetProperties(conn, thing.ID)
	assert.Equal(t, `"high"`, string(props["priority"]))
}

func TestDeleteProperty(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "t"})
	_ = SetProperty(conn, thing.ID, "tmp", json.RawMessage(`"x"`))

	require.NoError(t, DeleteProperty(conn, thing.ID, "tmp"), "DeleteProperty")
	props, _ := GetProperties(conn, thing.ID)
	_, ok := props["tmp"]
	assert.False(t, ok, "property still present after delete")
	// Deleting an absent key is a no-op.
	assert.NoError(t, DeleteProperty(conn, thing.ID, "tmp"), "delete absent key returned error")
}

func TestPropertyJSONRoundTrip(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "t"})

	cases := map[string]string{
		"a_string": `"hello"`,
		"a_number": `42`,
		"a_float":  `3.14`,
		"a_bool":   `true`,
		"an_array": `["one","two","three"]`,
		"an_obj":   `{"nested":{"k":"v"},"n":1}`,
	}
	for k, v := range cases {
		require.NoError(t, SetProperty(conn, thing.ID, k, json.RawMessage(v)), "SetProperty %s", k)
	}

	props, err := GetProperties(conn, thing.ID)
	require.NoError(t, err, "GetProperties")
	for k, want := range cases {
		assert.Equal(t, want, string(props[k]), "%s", k)
	}
}

func TestSetPropertiesNullDeletes(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "t"})
	_ = SetProperty(conn, thing.ID, "a", json.RawMessage(`"keep"`))
	_ = SetProperty(conn, thing.ID, "b", json.RawMessage(`"remove"`))

	err := SetProperties(conn, thing.ID, map[string]json.RawMessage{
		"b": json.RawMessage(`null`),
		"c": json.RawMessage(`"added"`),
	})
	require.NoError(t, err, "SetProperties")

	props, _ := GetProperties(conn, thing.ID)
	assert.Equal(t, `"keep"`, string(props["a"]))
	_, ok := props["b"]
	assert.False(t, ok, "b should be deleted by null; got %s", props["b"])
	assert.Equal(t, `"added"`, string(props["c"]))
}

func TestSetPropertyInvalidJSON(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "t"})
	err := SetProperty(conn, thing.ID, "bad", json.RawMessage(`not-json`))
	require.Error(t, err, "expected error for invalid JSON")
}

func TestPropertiesCascadeOnThingDelete(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "t"})
	_ = SetProperty(conn, thing.ID, "k", json.RawMessage(`"v"`))

	require.NoError(t, Exec(conn, "DELETE FROM things WHERE id = ?", thing.ID), "DELETE")
	props, err := GetProperties(conn, thing.ID)
	require.NoError(t, err, "GetProperties")
	assert.Empty(t, props, "expected no properties after cascade; got %v", props)
}
