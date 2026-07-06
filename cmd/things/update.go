package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

type UpdateCmd struct {
	ID     string `arg:"" optional:"" help:"Thing ID or prefix (singular fast path)."`
	Fields string `help:"Comma-separated dotted paths to project, or a named set: all or slim. Default (omitted) is the working view."`
	MessagePayload
}

type updateLine struct {
	ID string `json:"id,omitempty"`
	db.UpdateParams
}

func (c *UpdateCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, closureSets)
	if err != nil {
		return err
	}

	positionalUsed := false
	return runStream(c.Reader, os.Stdout, "update", func(enc *json.Encoder, raw []byte) bool {
		var line updateLine
		if err := strictDecode(raw, &line); err != nil {
			return writeLineError(enc, err, raw)
		}
		if err := db.ResolveUpdateProse(&line.UpdateParams); err != nil {
			return writeLineError(enc, err, raw)
		}

		id, err := resolveSingularID(c.ID, line.ID, &positionalUsed, "id")
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		msg, err := c.resolveMessage(line.Message)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		line.Message = msg

		existing, err := db.GetThingByPrefix(conn, id)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		thing, outcome, err := db.UpdateThing(conn, existing.ID, line.UpdateParams)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitClosureResult(enc, thing, outcome, sel, raw)
	})
}

// resolveSingularID reconciles a positional identifier with one supplied
// in the payload. Errors if both are set (duplication = two sources of
// truth, even when the values match), if neither is set, or if a
// positional id is given alongside a multi-line stream.
func resolveSingularID(positional, fromLine string, used *bool, field string) (string, error) {
	if positional == "" {
		if fromLine == "" {
			return "", &thingserr.ValidationError{
				Field:   field,
				Message: "required when no positional " + field + " is given",
			}
		}
		return fromLine, nil
	}
	if *used {
		return "", &thingserr.ValidationError{
			Message: "positional " + field + " supplied with multiple payload lines; drop the positional and put " + field + " in each line",
		}
	}
	if fromLine != "" {
		return "", &thingserr.ValidationError{
			Field:   field,
			Message: field + " supplied both positionally and in payload; pick one",
		}
	}
	*used = true
	return positional, nil
}
