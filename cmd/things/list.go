package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

type ListCmd struct {
	Filter string `help:"JSON filter: {\"status\": \"open\", \"type\": [\"plan\"], \"unparented\": true, \"stale\": true, \"frontier\": [\"ready\"], \"subtype\": [\"question\"], \"priority\": [1,-1], \"search\": \"text\", \"tags\": [\"api\", \"web\"], \"properties\": {\"custom_key\": \"value\"}}. type selects the authored kind (observation/task/plan), any-of like status. unparented keeps only things with no live child_of parent. stale:true keeps only live things untouched for more than 14 days. priority is membership ([1,-1]) or an inclusive range ({\"min\":1}). search matches case-insensitive substrings (OR across terms) over a thing's title/body, its goals' outcome/verification, and its comments. tags matches things carrying all of the listed tags (all-of). frontier selects on the derived value WITHIN whatever status already matched (it does not widen the default live-status set); status selects the authored lifecycle value." optional:""`
	Fields string `help:"Comma-separated dotted paths to project, or a named set: all (full shape) or slim (id,title,status). Default is the working view."`
	projectFlags
}

func (c *ListCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, listSets)
	if err != nil {
		return err
	}

	var params db.ListParams
	if c.Filter != "" {
		if err := parseListJSON(c.Filter, &params); err != nil {
			return err
		}
	}

	scope, err := c.scope()
	if err != nil {
		return err
	}
	params.Scope = scope

	things, err := db.ListThings(conn, params)
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for _, thing := range things {
		out, err := projectRecord(thing, sel)
		if err != nil {
			return err
		}
		if err := enc.Encode(out); err != nil {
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

// parseListJSON handles status/type/subtype as either a string or array of
// strings, unparented and stale as true-only bools, plus an optional properties
// object for filtering (single value or any-of array).
func parseListJSON(raw string, params *db.ListParams) error {
	var parsed struct {
		Status     json.RawMessage            `json:"status"`
		Type       json.RawMessage            `json:"type"`
		Unparented bool                       `json:"unparented"`
		Stale      bool                       `json:"stale"`
		Frontier   json.RawMessage            `json:"frontier"`
		Subtype    json.RawMessage            `json:"subtype"`
		Priority   json.RawMessage            `json:"priority"`
		Properties map[string]json.RawMessage `json:"properties"`
		Tags       json.RawMessage            `json:"tags"`
		Search     json.RawMessage            `json:"search"`
	}
	if err := strictDecode([]byte(raw), &parsed); err != nil {
		return err
	}

	parseStringOrArray := func(field string, raw json.RawMessage) ([]string, error) {
		var single string
		if err := json.Unmarshal(raw, &single); err == nil {
			return []string{single}, nil
		}
		var multiple []string
		if err := json.Unmarshal(raw, &multiple); err != nil {
			return nil, &thingserr.ValidationError{Field: field, Message: "must be a string or array of strings"}
		}
		return multiple, nil
	}

	if parsed.Status != nil {
		vals, err := parseStringOrArray("status", parsed.Status)
		if err != nil {
			return err
		}
		params.Status = asEnum[db.Status](vals)
	}

	if parsed.Type != nil {
		vals, err := parseStringOrArray("type", parsed.Type)
		if err != nil {
			return err
		}
		params.Type = asEnum[db.Type](vals)
	}

	params.Unparented = parsed.Unparented
	params.Stale = parsed.Stale

	if parsed.Frontier != nil {
		vals, err := parseStringOrArray("frontier", parsed.Frontier)
		if err != nil {
			return err
		}
		params.Frontier = asEnum[db.Frontier](vals)
	}

	if parsed.Subtype != nil {
		vals, err := parseStringOrArray("subtype", parsed.Subtype)
		if err != nil {
			return err
		}
		params.Subtype = vals
	}

	if parsed.Priority != nil {
		pf, err := parsePriorityFilter(parsed.Priority)
		if err != nil {
			return err
		}
		params.Priority = pf
	}

	if parsed.Tags != nil {
		var tags []string
		if err := json.Unmarshal(parsed.Tags, &tags); err != nil || len(tags) == 0 {
			return &thingserr.ValidationError{Field: "tags", Message: "must be a non-empty array of strings"}
		}
		params.Tags = tags
	}

	if parsed.Search != nil {
		var search string
		if err := json.Unmarshal(parsed.Search, &search); err != nil {
			return &thingserr.ValidationError{Field: "search", Message: "must be a string"}
		}
		params.Search = search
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

// parsePriorityFilter parses the top-level priority filter, which is either a
// membership array (e.g. [1,-1]) or an inclusive range object (e.g. {"min":1},
// {"min":-1,"max":1}). The two forms are distinguished by the JSON shape.
func parsePriorityFilter(raw json.RawMessage) (*db.PriorityFilter, error) {
	trimmed := bytes.TrimSpace(raw)
	switch {
	case len(trimmed) > 0 && trimmed[0] == '[':
		var vals []int
		if err := json.Unmarshal(trimmed, &vals); err != nil {
			return nil, &thingserr.ValidationError{Field: "priority", Message: "membership filter must be an array of integers"}
		}
		// An empty array constrains nothing and would match everything — the
		// opposite of intent, and the properties filter rejects an empty array
		// too. Keep the two surfaces consistent.
		if len(vals) == 0 {
			return nil, &thingserr.ValidationError{Field: "priority", Message: "membership filter must not be empty"}
		}
		return &db.PriorityFilter{Values: vals}, nil
	case len(trimmed) > 0 && trimmed[0] == '{':
		var r struct {
			Min *int `json:"min"`
			Max *int `json:"max"`
		}
		if err := strictDecode(trimmed, &r); err != nil {
			return nil, &thingserr.ValidationError{Field: "priority", Message: "range filter must be an object with optional min/max integers"}
		}
		// A range with neither bound constrains nothing and would match everything
		// — the opposite of intent, mirroring the empty-membership rejection above.
		if r.Min == nil && r.Max == nil {
			return nil, &thingserr.ValidationError{Field: "priority", Message: "range filter must set min and/or max"}
		}
		return &db.PriorityFilter{Min: r.Min, Max: r.Max}, nil
	default:
		return nil, &thingserr.ValidationError{Field: "priority", Message: "must be an array (membership) or object (range)"}
	}
}

// asEnum retypes a []string of filter values into a slice of a named-string enum
// (db.Status). The db layer validates the values; this only carries the type.
// Invalid strings stay strings of the enum type and are rejected there.
func asEnum[T ~string](ss []string) []T {
	out := make([]T, len(ss))
	for i, s := range ss {
		out[i] = T(s)
	}
	return out
}
