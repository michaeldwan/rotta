package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/michaeldwan/things/internal/thingserr"
)

// errSilentExit drives a non-zero exit without a top-level stderr dump —
// per-line errors are already on stdout.
var errSilentExit = errors.New("silent exit")

func missingPayloadError(cmd string) error {
	return &thingserr.ValidationError{
		Message: fmt.Sprintf(
			"%s: no payload provided. pass JSON via --body='{...}', --body=@/path/to/file.json, --body=- (stdin), piped stdin, or a heredoc",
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

type lineErrorEnvelope struct {
	Error  string         `json:"error"`
	Code   string         `json:"code,omitempty"`
	Detail map[string]any `json:"detail,omitempty"`
	Input  any            `json:"input"`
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
	var se thingserr.Structured
	if errors.As(err, &se) {
		env.Error = se.Error()
		env.Code = se.ErrorCode()
		env.Detail = se.ErrorDetail()
	} else {
		env.Error = err.Error()
	}
	_ = enc.Encode(env)
	return true
}

type lineFunc func(enc *json.Encoder, raw []byte) bool

// runStream reads NDJSON from r, invokes fn per line, and writes results
// (or per-line error envelopes) to w. Pass nil r to signal "no source".
func runStream(r io.ReadCloser, w io.Writer, cmd string, fn lineFunc) error {
	if r == nil {
		return missingPayloadError(cmd)
	}
	defer r.Close()

	enc := json.NewEncoder(w)
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 16*1024*1024)

	parsed, failed := 0, 0
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		parsed++
		// Clone: bufio.Scanner reuses its underlying buffer, and per-line
		// errors stash raw in the envelope's "input" field.
		raw := bytes.Clone(line)
		if fn(enc, raw) {
			failed++
		}
	}
	if err := sc.Err(); err != nil {
		return err
	}
	if parsed == 0 {
		return missingPayloadError(cmd)
	}
	if failed > 0 {
		return errSilentExit
	}
	return nil
}

