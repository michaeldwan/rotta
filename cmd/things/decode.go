package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

// strictDecode unmarshals raw into v, rejecting unknown top-level fields.
// Hallucinated or typo'd keys fail loudly instead of being silently dropped.
func strictDecode(raw string, v any) error {
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}
	if dec.More() {
		return fmt.Errorf("invalid JSON: unexpected trailing data")
	}
	return nil
}
