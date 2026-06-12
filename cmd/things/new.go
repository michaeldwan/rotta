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
	Payload
}

func (c *NewCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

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
		msg, err := c.resolveMessage(params.Message)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		params.Message = msg
		if params.Properties == nil {
			params.Properties = make(map[string]json.RawMessage, len(prov)+1)
		}
		for k, v := range prov {
			if _, set := params.Properties[k]; !set {
				params.Properties[k] = v
			}
		}
		// Stamp the resolved project into scope, replacing raw-provenance
		// guessing. A caller-supplied scope always wins; absent one, an
		// unresolved project is a loud per-line failure, never a guess.
		if _, set := params.Properties["scope"]; !set {
			if resolveErr != nil {
				return writeLineError(enc, resolveErr, raw)
			}
			params.Properties["scope"], _ = json.Marshal([]string{resolved.Project})
		}
		thing, err := db.CreateThing(conn, params)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		_ = enc.Encode(thing)
		return false
	})
}
