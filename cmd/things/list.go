package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

type ListCmd struct {
	Filter string `help:"JSON filter: {\"status\": \"open\", \"properties\": {\"type\": \"plan\"}}" optional:""`
	Fields string `help:"Comma-separated dotted paths to project, or 'all' for full shape. Default is a compact set."`
}

func (c *ListCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, thingAllowed, listDefaults)
	if err != nil {
		return err
	}

	var params db.ListParams
	if c.Filter != "" {
		if err := parseListJSON(c.Filter, &params); err != nil {
			return err
		}
	}

	things, err := db.ListThings(conn, params)
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for _, thing := range things {
		m, err := toJSONMap(thing)
		if err != nil {
			return err
		}
		if err := enc.Encode(orderize(sel.Project(m))); err != nil {
			return err
		}
	}
	return nil
}

// parsePropertyFilter normalizes a property filter value to raw JSON literals
// matching how properties are stored in the DB.
func parsePropertyFilter(key string, raw json.RawMessage) ([]string, error) {
	if len(raw) > 0 && raw[0] == '[' {
		var arr []json.RawMessage
		if err := json.Unmarshal(raw, &arr); err != nil {
			return nil, &thingserr.ValidationError{
				Field:   "properties." + key,
				Message: "invalid filter array",
			}
		}
		vals := make([]string, len(arr))
		for i, v := range arr {
			vals[i] = string(v)
		}
		return vals, nil
	}
	return []string{string(raw)}, nil
}

// parseListJSON handles status as either a string or array of strings,
// plus an optional properties object for filtering (single value or any-of array).
func parseListJSON(raw string, params *db.ListParams) error {
	var parsed struct {
		Status     json.RawMessage            `json:"status"`
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := strictDecode([]byte(raw), &parsed); err != nil {
		return err
	}

	if parsed.Status != nil {
		var single string
		if err := json.Unmarshal(parsed.Status, &single); err == nil {
			params.Status = []string{single}
		} else {
			var multiple []string
			if err := json.Unmarshal(parsed.Status, &multiple); err != nil {
				return &thingserr.ValidationError{Field: "status", Message: "must be a string or array of strings"}
			}
			params.Status = multiple
		}
	}

	if len(parsed.Properties) > 0 {
		params.Properties = make(map[string][]string, len(parsed.Properties))
		for k, raw := range parsed.Properties {
			vals, err := parsePropertyFilter(k, raw)
			if err != nil {
				return err
			}
			params.Properties[k] = vals
		}
	}
	return nil
}
