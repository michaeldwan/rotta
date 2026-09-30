package main

import (
	"context"
	"encoding/json"

	"github.com/michaeldwan/things/internal/db"
)

type NewCmd struct {
	Fields string `help:"Comma-separated dotted paths to project, or a named set: all or slim. Default (omitted) is the working view."`
	MessagePayload
}

func (c *NewCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *NewCmd) exec(cl *caller) error {
	sel, err := resolveSelector(c.Fields, mutationSets)
	if err != nil {
		return err
	}
	sels := applySelectors{thing: sel}
	a := cl.applier()

	return runStream(c.Reader, cl.out, "new", func(enc *json.Encoder, raw []byte) bool {
		if err := validateRawWithMessageFallback("new", raw, c.Message); err != nil {
			return writeLineError(enc, err, raw)
		}
		var params db.CreateParams
		if err := strictDecode(raw, &params); err != nil {
			return writeLineError(enc, err, raw)
		}
		// Reconcile the --message flag against the payload's message before the
		// engine takes over; prose resolution and provenance stamping are the
		// engine's (applyNew).
		msg, err := c.resolveMessage(params.Message)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		params.Message = msg
		res, err := a.applyNew(applyNewOp{CreateParams: params})
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitOpResult(enc, res, sels, raw)
	})
}
