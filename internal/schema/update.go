package schema

import (
	"encoding/json"
	"slices"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/thingserr"
)

// NormalizeUpdateNulls applies the shared update-patch null semantics before a
// patch is merged and validated. Body and subtype use a top-level null as a
// clear-to-empty operation. type is NOT one of them, despite sitting beside
// subtype on the row: subtype is a freeform label that can legitimately be
// cleared, while every thing has a type, so a null there is a mistake, not an
// erasure. reparent_to also accepts a top-level null: it means "unparent",
// unlike its sibling reparent_notes_to, which refuses null outright (a sweep
// with no destination has to reach a human). Properties keeps its existing
// bag-level rule: the object itself must be present, and null values inside it
// delete keys. Required/scalar fields reject null before the merged document is
// built.
func NormalizeUpdateNulls(raw json.RawMessage, p *db.UpdateParams) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return &thingserr.InvalidJSONError{Detail: err.Error()}
	}
	for field, value := range fields {
		if !jsonutil.IsNull(value) {
			continue
		}
		switch field {
		case "body":
			v := db.NewProseLiteral("")
			p.Body = &v
		case "subtype":
			v := ""
			p.Subtype = &v
		case "reparent_to":
			v := ""
			p.ReparentTo = &v
		case "properties":
			return &thingserr.ValidationError{Field: field, Message: "must be an object; use null values inside properties to delete keys"}
		case "id", "title", "status", "type", "message":
			return &thingserr.ValidationError{Field: field, Message: "must not be null"}
		}
	}
	return nil
}

// ValidateMergedUpdate overlays patch on before, then validates the resulting
// document against the same schema as `things new`. This is the shared
// update-write seam used by the CLI/apply path and the web status-write path.
//
// The overlay is still mutation-scoped: unrelated edits to goalless rows are
// not retroactively blocked. Status and goals patches run the storage-layer goal
// check when the resulting status requires a goal. Reserved stored properties
// are ignored unless this patch writes a new non-null reserved key.
// db.UpdateThing keeps the stateful storage checks, including the two type
// invariants, which are final-state checks at the transaction boundary rather
// than schema rules (see mergeUpdateDocument).
func ValidateMergedUpdate(before db.Thing, patch db.UpdateParams) error {
	return Validate("new", mergeUpdateDocument(before, patch))
}

func mergeUpdateDocument(before db.Thing, patch db.UpdateParams) map[string]any {
	title := before.Title
	if patch.Title != nil {
		title = *patch.Title
	}
	body := before.Body
	if patch.Body != nil {
		body = patch.Body.Literal()
	}
	status := before.Status
	if patch.Status != nil {
		status = *patch.Status
	}
	subtype := before.Subtype
	if patch.Subtype != nil {
		subtype = *patch.Subtype
	}
	properties := mergePropertiesForValidation(before.Properties, patch.Properties)

	merged := map[string]any{
		"title": title,
		"body":  body,
	}
	// Status-dependent gates are operation-scoped: an already-terminal row should
	// not need fresh narration on an unrelated edit. Include status only when this
	// patch supplies one, so the terminal-message gate runs against the transition
	// the caller is actually making. The storage-layer goal check reads goal rows,
	// so a goals edit doesn't force status into the merged document.
	if patch.Status != nil {
		merged["status"] = status
	}
	if subtype != "" || patch.Subtype != nil {
		merged["subtype"] = subtype
	}
	// type is deliberately absent, and stays absent. The two type invariants do
	// not live in this layer: they are final-state checks in storage
	// (internal/db/type_invariants.go), registered by the writes that put a row
	// in play and run at the end of the transaction. That is forced by their
	// scope — link and unlink move a row across invariant 2 and have no schema
	// payload to merge here at all, and a task created in one apply op is
	// parented by a later one, so no op-by-op check could pass it. Nothing in
	// the `new` schema references type, so including it here would buy no
	// coverage; storage validates membership on both paths.
	if len(before.Scopes) > 0 {
		merged["scopes"] = before.Scopes
	}
	if len(properties) > 0 {
		merged["properties"] = properties
	}
	if patch.Message != "" {
		merged["message"] = patch.Message
	}
	return merged
}

func mergePropertiesForValidation(before, patch map[string]json.RawMessage) map[string]json.RawMessage {
	if len(before) == 0 && patch == nil {
		return nil
	}
	out := make(map[string]json.RawMessage, len(before)+len(patch))
	for k, v := range before {
		if isColumnKey(k) {
			continue
		}
		out[k] = append(json.RawMessage(nil), v...)
	}
	for k, v := range patch {
		if jsonutil.IsNull(v) {
			delete(out, k)
			continue
		}
		out[k] = v
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func isColumnKey(key string) bool {
	return slices.Contains(db.ColumnKeys(), key)
}
