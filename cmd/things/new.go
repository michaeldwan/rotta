package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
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

	sel, err := resolveSelector(c.Fields, mutationSets)
	if err != nil {
		return err
	}

	prov := provenance.Detect(provenance.Env{})
	// Resolve the project once for the whole stream. A failure is not fatal
	// here — it only bites a line that doesn't carry an explicit scope, where
	// stamping the resolved project is the alternative to guessing.
	resolved, resolveErr := project.Resolve(project.Env{})

	return runStream(c.Reader, os.Stdout, "new", func(enc *json.Encoder, raw []byte) bool {
		var params db.CreateParams
		if err := strictDecode(raw, &params); err != nil {
			return writeLineError(enc, err, raw)
		}
		if err := db.ResolveCreateProse(&params); err != nil {
			return writeLineError(enc, err, raw)
		}
		msg, err := c.resolveMessage(params.Message)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		params.Message = msg
		if err := stampProvenanceScope(&params, prov, resolved, resolveErr); err != nil {
			return writeLineError(enc, err, raw)
		}
		thing, err := db.CreateThing(conn, params)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitProjected(enc, thing, sel, raw)
	})
}
