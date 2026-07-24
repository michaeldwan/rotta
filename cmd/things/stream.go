package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/thingserr"
)

// errSilentExit drives a non-zero exit without a top-level stderr dump —
// per-line errors are already on stdout.
var errSilentExit = errors.New("silent exit")

func missingPayloadError(cmd string) error {
	return &thingserr.ValidationError{
		Message: fmt.Sprintf(
			"%s: no payload provided. pass JSON via --body='{...}', --body=@/path/to/file.json, or --body=@- (stdin, e.g. a heredoc piped to @-)",
			cmd,
		),
	}
}

// strictDecode parses one JSON document from raw into v, rejecting unknown
// top-level fields and trailing data.
func strictDecode(raw []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return &thingserr.InvalidJSONError{Detail: err.Error()}
	}
	if dec.More() {
		return &thingserr.InvalidJSONError{Detail: "unexpected trailing data"}
	}
	return nil
}

// validateRawThenStrictDecode is the command-boundary input seam: validate the
// caller's JSON bytes against the published command schema before typed decode
// can collapse explicit nulls into zero values or otherwise erase wire intent.
func validateRawThenStrictDecode(cmd string, raw []byte, v any) error {
	if err := schema.ValidateRaw(cmd, raw); err != nil {
		return err
	}
	return strictDecode(raw, v)
}

// validateRawWithMessageFallback validates a payload using a command-line
// --message fallback when the payload omitted message. The command still decodes
// the original raw bytes, then resolveMessage performs the real invocation
// reconciliation (including the "payload and flag both supplied" error).
func validateRawWithMessageFallback(cmd string, raw []byte, fallback string) error {
	validationRaw, err := rawWithMessageFallback(raw, fallback)
	if err != nil {
		return err
	}
	return schema.ValidateRaw(cmd, validationRaw)
}

func rawWithMessageFallback(raw []byte, fallback string) ([]byte, error) {
	if fallback == "" {
		return raw, nil
	}
	var inst any
	if err := json.Unmarshal(raw, &inst); err != nil {
		return nil, &thingserr.InvalidJSONError{Detail: err.Error()}
	}
	obj, ok := inst.(map[string]any)
	if !ok {
		return raw, nil
	}
	if message, ok := obj["message"]; ok {
		if s, ok := message.(string); !ok || s != "" {
			return raw, nil
		}
	}
	obj["message"] = fallback
	out, err := json.Marshal(obj)
	if err != nil {
		return nil, err
	}
	return out, nil
}

type lineErrorEnvelope struct {
	Error  string         `json:"error"`
	Code   string         `json:"code,omitempty"`
	Detail map[string]any `json:"detail,omitempty"`
	Input  any            `json:"input"`
}

// newJSONEncoder is the package's sole JSON output constructor. Commands use
// it or emitJSON so every JSON line keeps literal <, >, and &.
func newJSONEncoder(w io.Writer) *json.Encoder {
	return jsonutil.NewEncoder(w)
}

// emitJSON writes one JSON line through the shared encoder.
func emitJSON(w io.Writer, v any) error {
	return newJSONEncoder(w).Encode(v)
}

// writeLineError emits a per-line error envelope to enc and always returns
// true so callers can `return writeLineError(...)` from the per-line closure.
func writeLineError(enc *json.Encoder, err error, raw []byte) bool {
	var input any
	if json.Valid(raw) {
		input = json.RawMessage(raw)
	} else {
		input = string(raw)
	}
	env := lineErrorEnvelope{Input: input}
	if se, ok := errors.AsType[thingserr.Structured](err); ok {
		env.Error = se.Error()
		env.Code = se.ErrorCode()
		env.Detail = se.ErrorDetail()
	} else {
		env.Error = err.Error()
	}
	_ = enc.Encode(env)
	return true
}

// jsonErrorDetail builds a description of a JSON parse error that an agent can
// act on in one turn: which value failed, byte offset, the underlying parse
// message, and a context snippet showing surrounding input.
func jsonErrorDetail(err error, valueNum int, input []byte) string {
	var synErr *json.SyntaxError
	if !errors.As(err, &synErr) {
		// No offset info (e.g. "unexpected EOF"). Show trailing input as context.
		if len(input) > 0 {
			start := max(0, len(input)-80)
			snippet := string(input[start:])
			return fmt.Sprintf("value %d: %s (near end of %q)", valueNum, err.Error(), snippet)
		}
		return fmt.Sprintf("value %d: %s", valueNum, err.Error())
	}
	offset := min(int(synErr.Offset), len(input))

	// Context snippet: up to 40 bytes before and after the error offset.
	start := max(0, offset-40)
	end := min(len(input), offset+40)
	if start > end {
		start = end
	}
	snippet := string(input[start:end])

	return fmt.Sprintf("value %d at byte %d: %s (near %q)", valueNum, offset, synErr.Error(), snippet)
}

// emitEach streams one JSONL line per id in input order — a rendered result,
// or a per-line error envelope. For each id it calls render to produce the
// output value; a render error (e.g. an unresolved id) becomes an error
// envelope keyed on that id and the loop continues. If any id errored, it
// returns errSilentExit so the process exits non-zero while the successful
// lines stay on stdout. This is the read-command counterpart to runStream: the
// show and tree commands share it (tree's render adds a project-boundary
// guard), so the resolve→render→encode→error-bookkeeping→exit loop lives once.
func emitEach(w io.Writer, ids []string, render func(id string) (any, error)) error {
	enc := newJSONEncoder(w)
	failed := 0
	for _, id := range ids {
		out, err := render(id)
		if err != nil {
			writeLineError(enc, err, []byte(id))
			failed++
			continue
		}
		if err := enc.Encode(out); err != nil {
			return err
		}
	}
	if failed > 0 {
		return errSilentExit
	}
	return nil
}

type lineFunc func(enc *json.Encoder, raw []byte) bool

// runStream reads JSON values from r, invokes fn per value, and writes results
// (or per-value error envelopes) to w. Input may be JSON Lines (one minified
// object per line) or pretty-printed JSON (objects spanning multiple lines).
// The decoder reads complete JSON values regardless of whitespace, so heredocs
// containing pretty-printed JSON work correctly.
// Pass nil r to signal "no source".
func runStream(r io.ReadCloser, w io.Writer, cmd string, fn lineFunc) error {
	if r == nil {
		return missingPayloadError(cmd)
	}
	defer r.Close()

	enc := newJSONEncoder(w)

	// Tee input so we can show context snippets on parse errors.
	// inputBuf grows with total input size — acceptable for CLI payloads
	// (typically <1MB). The old bufio.Scanner capped at 16MB per line;
	// if bounded input becomes necessary, wrap with io.LimitedWriter.
	var inputBuf bytes.Buffer
	dec := json.NewDecoder(io.TeeReader(r, &inputBuf))

	parsed, failed := 0, 0
	for dec.More() {
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return &thingserr.InvalidJSONError{
				Detail: jsonErrorDetail(err, parsed+1, inputBuf.Bytes()),
			}
		}
		parsed++
		if fn(enc, []byte(raw)) {
			failed++
		}
	}
	if parsed == 0 {
		return missingPayloadError(cmd)
	}
	if failed > 0 {
		return errSilentExit
	}
	return nil
}
