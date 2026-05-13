package main

import (
	"encoding/json"
	"fmt"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

type NewCmd struct {
	JSON string `help:"JSON input: {\"title\": \"...\", \"body\": \"...\"}" required:""`
}

func (c *NewCmd) Run(conn *sqlite.Conn) error {
	var params db.CreateParams
	if err := json.Unmarshal([]byte(c.JSON), &params); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}

	thing, err := db.CreateThing(conn, params)
	if err != nil {
		return err
	}

	return json.NewEncoder(os.Stdout).Encode(thing)
}
