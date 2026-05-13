package main

import (
	"encoding/json"
	"fmt"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/provenance"
)

type NewCmd struct {
	JSON string `help:"JSON input: {\"title\": \"...\", \"body\": \"...\", \"properties\": {...}}" required:""`
}

func (c *NewCmd) Run(conn *sqlite.Conn) error {
	var params db.CreateParams
	if err := json.Unmarshal([]byte(c.JSON), &params); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}

	if params.Properties == nil {
		params.Properties = map[string]json.RawMessage{}
	}
	for k, v := range provenance.Detect(provenance.Env{}) {
		if _, set := params.Properties[k]; !set {
			params.Properties[k] = v
		}
	}

	thing, err := db.CreateThing(conn, params)
	if err != nil {
		return err
	}

	return json.NewEncoder(os.Stdout).Encode(thing)
}
