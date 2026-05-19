package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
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
			params.Properties = make(map[string]json.RawMessage, len(prov))
		}
		for k, v := range prov {
			if _, set := params.Properties[k]; !set {
				params.Properties[k] = v
			}
		}
		thing, err := db.CreateThing(conn, params)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		_ = enc.Encode(thing)
		return false
	})
}
