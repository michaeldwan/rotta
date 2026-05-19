package db

import (
	"encoding/json"
	"testing"
)

func TestSetGetProperty(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "t"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	if err := SetProperty(conn, thing.ID, "type", json.RawMessage(`"task"`)); err != nil {
		t.Fatalf("SetProperty: %v", err)
	}

	props, err := GetProperties(conn, thing.ID)
	if err != nil {
		t.Fatalf("GetProperties: %v", err)
	}
	if string(props["type"]) != `"task"` {
		t.Errorf("type = %s, want \"task\"", props["type"])
	}
}

func TestSetPropertyOverwrites(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "t"})

	if err := SetProperty(conn, thing.ID, "priority", json.RawMessage(`"low"`)); err != nil {
		t.Fatalf("SetProperty: %v", err)
	}
	if err := SetProperty(conn, thing.ID, "priority", json.RawMessage(`"high"`)); err != nil {
		t.Fatalf("SetProperty overwrite: %v", err)
	}
	props, _ := GetProperties(conn, thing.ID)
	if string(props["priority"]) != `"high"` {
		t.Errorf("priority = %s, want \"high\"", props["priority"])
	}
}

func TestDeleteProperty(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "t"})
	_ = SetProperty(conn, thing.ID, "tmp", json.RawMessage(`"x"`))

	if err := DeleteProperty(conn, thing.ID, "tmp"); err != nil {
		t.Fatalf("DeleteProperty: %v", err)
	}
	props, _ := GetProperties(conn, thing.ID)
	if _, ok := props["tmp"]; ok {
		t.Errorf("property still present after delete")
	}
	// Deleting an absent key is a no-op.
	if err := DeleteProperty(conn, thing.ID, "tmp"); err != nil {
		t.Errorf("delete absent key returned error: %v", err)
	}
}

func TestPropertyJSONRoundTrip(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "t"})

	cases := map[string]string{
		"a_string": `"hello"`,
		"a_number": `42`,
		"a_float":  `3.14`,
		"a_bool":   `true`,
		"an_array": `["one","two","three"]`,
		"an_obj":   `{"nested":{"k":"v"},"n":1}`,
	}
	for k, v := range cases {
		if err := SetProperty(conn, thing.ID, k, json.RawMessage(v)); err != nil {
			t.Fatalf("SetProperty %s: %v", k, err)
		}
	}

	props, err := GetProperties(conn, thing.ID)
	if err != nil {
		t.Fatalf("GetProperties: %v", err)
	}
	for k, want := range cases {
		if string(props[k]) != want {
			t.Errorf("%s = %s, want %s", k, props[k], want)
		}
	}
}

func TestSetPropertiesNullDeletes(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "t"})
	_ = SetProperty(conn, thing.ID, "a", json.RawMessage(`"keep"`))
	_ = SetProperty(conn, thing.ID, "b", json.RawMessage(`"remove"`))

	err := SetProperties(conn, thing.ID, map[string]json.RawMessage{
		"b": json.RawMessage(`null`),
		"c": json.RawMessage(`"added"`),
	})
	if err != nil {
		t.Fatalf("SetProperties: %v", err)
	}

	props, _ := GetProperties(conn, thing.ID)
	if string(props["a"]) != `"keep"` {
		t.Errorf("a = %s, want \"keep\"", props["a"])
	}
	if _, ok := props["b"]; ok {
		t.Errorf("b should be deleted by null; got %s", props["b"])
	}
	if string(props["c"]) != `"added"` {
		t.Errorf("c = %s, want \"added\"", props["c"])
	}
}

func TestSetPropertyInvalidJSON(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "t"})
	err := SetProperty(conn, thing.ID, "bad", json.RawMessage(`not-json`))
	if err == nil {
		t.Fatal("expected error for invalid JSON")
	}
}

func TestPropertiesCascadeOnThingDelete(t *testing.T) {
	_, conn := connForTest(t)
	thing, _ := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "t"})
	_ = SetProperty(conn, thing.ID, "k", json.RawMessage(`"v"`))

	if err := Exec(conn, "DELETE FROM things WHERE id = ?", thing.ID); err != nil {
		t.Fatalf("DELETE: %v", err)
	}
	props, err := GetProperties(conn, thing.ID)
	if err != nil {
		t.Fatalf("GetProperties: %v", err)
	}
	if len(props) != 0 {
		t.Errorf("expected no properties after cascade; got %v", props)
	}
}
