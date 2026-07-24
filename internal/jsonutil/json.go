package jsonutil

import (
	"bytes"
	"encoding/json"
	"io"
)

// NewEncoder returns a json.Encoder that doesn't escape <, >, and &.
// This tool's JSON goes to a terminal, fetch, and SQLite columns, never into an
// HTML <script> block.
func NewEncoder(w io.Writer) *json.Encoder {
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	return encoder
}

// Marshal is json.Marshal without HTML escaping or Encoder.Encode's trailing newline.
// This tool's JSON goes to a terminal, fetch, and SQLite columns, never into an
// HTML <script> block.
func Marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := NewEncoder(&buf).Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}
