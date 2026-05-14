package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/provenance"
)

type NewCmd struct {
	JSON string `help:"JSON input: {\"title\": \"...\", \"body\": \"...\", \"status\": \"open|active|done|canceled\", \"properties\": {...}}" required:""`
}

func (c *NewCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	var params db.CreateParams
	if err := strictDecode(c.JSON, &params); err != nil {
		return err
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
