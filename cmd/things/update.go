package main

import (
	"context"
	"encoding/json"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/opline"
	"github.com/michaeldwan/things/internal/thingserr"
)

type UpdateCmd struct {
	ID     string `arg:"" optional:"" help:"Thing ID or prefix (singular fast path)."`
	Fields string `help:"Comma-separated dotted paths to project, or a named set: all or slim. Default (omitted) is the working view."`
	MessagePayload
}

// updateLine is opline.UpdateLine: the payload's wire shape lives there (not
// here, package main) so internal/schema can reflect the same type this
// decodes into.
type updateLine = opline.UpdateLine

func (c *UpdateCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *UpdateCmd) exec(cl *caller) error {
	sel, err := resolveSelector(c.Fields, mutationSets)
	if err != nil {
		return err
	}
	sels := applySelectors{thing: sel}
	a := cl.applier()

	positionalUsed := false
	return runStream(c.Reader, cl.out, "update", func(enc *json.Encoder, raw []byte) bool {
		var line updateLine
		if err := validateRawThenStrictDecode("update", raw, &line); err != nil {
			return writeLineError(enc, err, raw)
		}
		// Reconcile the positional id and the --message flag against the payload
		// before the engine takes over; prose resolution and the mutation are the
		// engine's (applyUpdate).
		id, err := resolveSingularID(c.ID, line.ID, &positionalUsed, "id")
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		line.ID = id
		msg, err := c.resolveMessage(line.Message)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		line.Message = msg

		res, err := a.applyUpdate(applyUpdateOp{UpdateLine: line}, raw)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitOpResult(enc, res, sels, raw)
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
