package jsonutil

import (
	"bytes"
	"encoding/json"
)

// IsNull reports whether raw is the JSON null literal, ignoring surrounding whitespace.
func IsNull(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}
