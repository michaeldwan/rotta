package main

import (
	"encoding/json"
	"fmt"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

type ListCmd struct {
	JSON string `help:"JSON filter: {\"status\": \"open\"} or {\"status\": [\"open\", \"active\"]}" optional:""`
}

func (c *ListCmd) Run(conn *sqlite.Conn) error {
	var params db.ListParams
	if c.JSON != "" {
		if err := parseListJSON(c.JSON, &params); err != nil {
			return err
		}
	}

	things, err := db.ListThings(conn, params)
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for _, thing := range things {
		if err := enc.Encode(thing); err != nil {
			return err
		}
	}
	return nil
}

// parseListJSON handles status as either a string or array of strings.
func parseListJSON(raw string, params *db.ListParams) error {
	var parsed struct {
		Status json.RawMessage `json:"status"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}

	if parsed.Status == nil {
		return nil
	}

	var single string
	if err := json.Unmarshal(parsed.Status, &single); err == nil {
		params.Status = []string{single}
		return nil
	}

	var multiple []string
	if err := json.Unmarshal(parsed.Status, &multiple); err == nil {
		params.Status = multiple
		return nil
	}

	return fmt.Errorf("status must be a string or array of strings")
}
