package main

import (
	"context"
	"encoding/json"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

type LinkCmd struct {
	Source string `arg:"" optional:"" help:"Source thing ID or prefix (singular fast path)."`
	Target string `arg:"" optional:"" help:"Target thing ID or prefix (singular fast path)."`
	Payload
}

type linkLine struct {
	Source string `json:"source,omitempty"`
	Target string `json:"target,omitempty"`
	db.CreateEdgeParams
}

func (c *LinkCmd) Run(ctx context.Context, database *db.DB) error {
	return runEdgeStream(ctx, database, c.Source, c.Target, &c.Payload, "link",
		func(conn *sqlite.Conn, enc *json.Encoder, sourceID, targetID string, line linkLine, raw []byte) bool {
			edge, err := db.CreateEdge(conn, sourceID, targetID, line.CreateEdgeParams)
			if err != nil {
				return writeLineError(enc, err, raw)
			}
			_ = enc.Encode(edge)
			return false
		})
}

// runEdgeStream backs both `link` and `unlink`. The (source, target)
// positional pair, when supplied, is a singular fast path; bulk streams
// must put source/target in each payload line. The Payload is needed to
// reconcile the --message flag with each line's message field.
func runEdgeStream(
	ctx context.Context,
	database *db.DB,
	positionalSource, positionalTarget string,
	payload *Payload,
	cmd string,
	process func(conn *sqlite.Conn, enc *json.Encoder, sourceID, targetID string, line linkLine, raw []byte) bool,
) error {
	if (positionalSource == "") != (positionalTarget == "") {
		return &thingserr.ValidationError{
			Field:   "target",
			Message: cmd + ": source and target must be supplied together as positional args",
		}
	}

	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	positionalUsed := false
	return runStream(payload.Reader, os.Stdout, cmd, func(enc *json.Encoder, raw []byte) bool {
		var line linkLine
		if err := strictDecode(raw, &line); err != nil {
			return writeLineError(enc, err, raw)
		}

		sourceID, targetID, err := resolveEdgeEndpoints(
			positionalSource, positionalTarget, line.Source, line.Target, &positionalUsed,
		)
		if err != nil {
			return writeLineError(enc, err, raw)
		}

		msg, err := payload.resolveMessage(line.Message)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		line.Message = msg

		sThing, tThing, err := resolvePair(conn, sourceID, targetID)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return process(conn, enc, sThing.ID, tThing.ID, line, raw)
	})
}

func resolveEdgeEndpoints(positionalSource, positionalTarget, fromSource, fromTarget string, used *bool) (string, string, error) {
	if positionalSource == "" {
		if fromSource == "" || fromTarget == "" {
			return "", "", &thingserr.ValidationError{
				Message: "source and target required when no positional pair is given",
			}
		}
		return fromSource, fromTarget, nil
	}
	if *used {
		return "", "", &thingserr.ValidationError{
			Message: "positional source/target supplied with multiple payload lines; drop the positionals and put source/target in each line",
		}
	}
	if fromSource != "" || fromTarget != "" {
		return "", "", &thingserr.ValidationError{
			Message: "source/target supplied both positionally and in payload; pick one",
		}
	}
	*used = true
	return positionalSource, positionalTarget, nil
}
