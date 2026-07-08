package db

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/invopop/jsonschema"
	orderedmap "github.com/pb33f/ordered-map/v2"

	"github.com/michaeldwan/things/internal/input"
	"github.com/michaeldwan/things/internal/thingserr"
)

// ProseField is an input field that decodes either as a literal string or as a
// file reference {"@file":"path"}. The two cases are held in distinct fields so
// a literal can never be mistaken for a ref — there is no in-band sentinel to
// collide with. Decode is deliberately pure: callers run an explicit resolve
// pass to read the file before validation or persistence.
type ProseField struct {
	literal string
	path    string
	isRef   bool
}

// UnmarshalJSON accepts either a plain JSON string or the sentinel object
// {"@file":"<path>"}. Unknown keys inside the sentinel are rejected here;
// missing or empty paths are left for the resolve pass so they surface as
// validation errors rather than JSON errors.
func (p *ProseField) UnmarshalJSON(raw []byte) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return fmt.Errorf("must be string or {\"@file\":...}")
	}
	switch trimmed[0] {
	case '"':
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*p = ProseField{literal: s}
		return nil
	case '{':
		var ref struct {
			File string `json:"@file"`
		}
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&ref); err != nil {
			return err
		}
		*p = ProseField{path: ref.File, isRef: true}
		return nil
	}
	return fmt.Errorf("must be string or {\"@file\":...}")
}

// MarshalJSON reproduces the wire shape UnmarshalJSON accepted: the
// {"@file":"path"} sentinel for an unresolved file ref, a plain string
// otherwise. Symmetric with UnmarshalJSON so a decoded-then-marshaled value
// round-trips — needed to re-serialize a params struct for schema validation
// without losing the ref/literal distinction (the struct's fields are
// unexported, so the default reflection-based marshaler would emit `{}`).
func (p ProseField) MarshalJSON() ([]byte, error) {
	if p.isRef {
		return json.Marshal(struct {
			File string `json:"@file"`
		}{p.path})
	}
	return json.Marshal(p.literal)
}

// JSONSchema reflects ProseField as the oneOf UnmarshalJSON accepts: a plain
// string, or the {"@file": path} sentinel object.
func (ProseField) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{
		OneOf: []*jsonschema.Schema{
			{Type: "string"},
			fileRefSchema(),
		},
	}
}

// FileRefSchemaDescription documents the {"@file": path} sentinel object
// ProseField's UnmarshalJSON accepts as an alternative to a literal string.
// Exported so internal/schema's hand-authored fileRefSchema (which describes
// the identical shape without going through invopop reflection) can share
// the same text instead of a second copy drifting out of sync.
const FileRefSchemaDescription = `Read this field's raw contents from the named file, relative to the current working directory. Distinct from --body @file, which reads the whole payload.`

// fileRefSchema describes the {"@file": path} sentinel object ProseField's
// UnmarshalJSON accepts as an alternative to a literal string.
func fileRefSchema() *jsonschema.Schema {
	one := uint64(1)
	props := orderedmap.New[string, *jsonschema.Schema]()
	props.Set("@file", &jsonschema.Schema{Type: "string", MinLength: &one})
	return &jsonschema.Schema{
		Type:                 "object",
		Description:          FileRefSchemaDescription,
		Properties:           props,
		Required:             []string{"@file"},
		AdditionalProperties: jsonschema.FalseSchema,
	}
}

// NewProseLiteral returns a ProseField holding s as literal user prose.
func NewProseLiteral(s string) ProseField {
	return ProseField{literal: s}
}

// fileRef returns the unresolved file path and whether this field is a file
// ref awaiting resolution.
func (p ProseField) fileRef() (string, bool) {
	return p.path, p.isRef
}

// Literal returns the literal value. An unresolved file ref has no literal and
// returns ""; callers must run the resolve pass first.
func (p ProseField) Literal() string {
	return p.literal
}

// requireResolved guards the storage boundary: every prose field must be a
// literal by the time it reaches CreateThing/UpdateThing. An unresolved ref
// here means a caller skipped the resolve pass — a programmer error, surfaced
// loudly rather than silently persisting an empty value.
func requireResolved(fields ...ProseField) error {
	for _, p := range fields {
		if p.isRef {
			return &thingserr.InternalError{Err: fmt.Errorf("prose file ref %q reached storage unresolved", p.path)}
		}
	}
	return nil
}

// ResolveProse reads a file-ref field's contents in place, leaving literals
// untouched. A bad path surfaces as a validation error stamped with field so
// the caller learns which prose field failed. This is the explicit resolve pass
// the decoder defers to; run it before validation or persistence.
func ResolveProse(field string, p *ProseField) error {
	path, ok := p.fileRef()
	if !ok {
		return nil
	}
	content, err := input.ReadFile(path)
	if err != nil {
		if ve, ok := errors.AsType[*thingserr.ValidationError](err); ok {
			return &thingserr.ValidationError{Field: field, Message: ve.Message}
		}
		return err
	}
	*p = NewProseLiteral(content)
	return nil
}

// ResolveCreateProse resolves every prose file ref on create params.
func ResolveCreateProse(p *CreateParams) error {
	if err := ResolveProse("body", &p.Body); err != nil {
		return err
	}
	if err := ResolveProse("outcome", &p.Outcome); err != nil {
		return err
	}
	return ResolveProse("conditions", &p.Conditions)
}

// ResolveUpdateProse resolves every supplied prose file ref on update params;
// nil (unset) fields are left alone.
func ResolveUpdateProse(p *UpdateParams) error {
	for _, f := range []struct {
		name  string
		value *ProseField
	}{
		{"body", p.Body},
		{"outcome", p.Outcome},
		{"conditions", p.Conditions},
	} {
		if f.value == nil {
			continue
		}
		if err := ResolveProse(f.name, f.value); err != nil {
			return err
		}
	}
	return nil
}
