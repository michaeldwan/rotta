package main

import (
	"encoding/json"
	"strings"

	"github.com/michaeldwan/things/internal/thingserr"
)

// strictDecode unmarshals raw into v, rejecting unknown top-level fields.
// Hallucinated or typo'd keys fail loudly instead of being silently dropped.
func strictDecode(raw string, v any) error {
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return &thingserr.InvalidJSONError{Detail: err.Error()}
	}
	if dec.More() {
		return &thingserr.InvalidJSONError{Detail: "unexpected trailing data"}
	}
	return nil
}
