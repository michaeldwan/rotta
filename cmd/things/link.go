package main

import (
	"context"
	"encoding/json"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/opline"
	"github.com/michaeldwan/things/internal/thingserr"
)

type LinkCmd struct {
	Source string `arg:"" optional:"" help:"Source thing ID or prefix (singular fast path)."`
	Target string `arg:"" optional:"" help:"Target thing ID or prefix (singular fast path)."`
	Fields string `help:"Comma-separated dotted paths to project the edge, or a named set: all or slim. Default (omitted) is the trimmed edge default."`
	Payload
}

// linkLine is opline.LinkLine: the payload's wire shape lives there (not
// here, package main) so internal/schema can reflect the same type this
// decodes into.
type linkLine = opline.LinkLine

func (c *LinkCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *LinkCmd) exec(cl *caller) error {
	return runEdgeStream(cl, c.Source, c.Target, &c.Payload, c.Fields, "link", false)
}

// runEdgeStream backs both `link` and `unlink`. The (source, target)
// positional pair, when supplied, is a singular fast path; bulk streams
// must put source/target in each payload line. It reconciles the positional
// pair, then hands each op to the engine (applyEdge) — the link-vs-unlink
// branch, the type check, and the mutation all live there.
func runEdgeStream(
	cl *caller,
	positionalSource, positionalTarget string,
	payload *Payload,
	fields, cmd string,
	unlink bool,
) error {
	if (positionalSource == "") != (positionalTarget == "") {
		return &thingserr.ValidationError{
			Field:   "target",
			Message: cmd + ": source and target must be supplied together as positional args",
		}
	}

	sel, err := resolveSelector(fields, edgeSets)
	if err != nil {
		return err
	}
	sels := applySelectors{edge: sel}

	a := cl.applier()

	positionalUsed := false
	return runStream(payload.Reader, cl.out, cmd, func(enc *json.Encoder, raw []byte) bool {
		var line linkLine
		if err := validateRawThenStrictDecode(cmd, raw, &line); err != nil {
			return writeLineError(enc, err, raw)
		}

		sourceID, targetID, err := resolveEdgeEndpoints(
			positionalSource, positionalTarget, line.Source, line.Target, &positionalUsed,
		)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		line.Source, line.Target = sourceID, targetID

		res, err := a.applyEdge(applyEdgeOp{LinkLine: line}, unlink)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitOpResult(enc, res, sels, raw)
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
