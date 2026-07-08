package schema

import (
	"encoding/json"
	"slices"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/thingserr"
)

// NormalizeUpdateNulls applies the shared update-patch null semantics before a
// patch is merged and validated. Body, subtype, outcome, and conditions use a
// top-level null as a clear-to-empty operation. Properties keeps its existing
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
		case "outcome":
			v := db.NewProseLiteral("")
			p.Outcome = &v
		case "conditions":
			v := db.NewProseLiteral("")
			p.Conditions = &v
		case "properties":
			return &thingserr.ValidationError{Field: field, Message: "must be an object; use null values inside properties to delete keys"}
		case "id", "title", "status", "type", "priority", "message":
			return &thingserr.ValidationError{Field: field, Message: "must not be null"}
		}
	}
	return nil
}

// ValidateMergedUpdate overlays patch on before, then validates the resulting
// document against the same schema as `things new`. This is the shared
// update-write seam used by the CLI/apply path and the web status-write path.
//
// The overlay is still mutation-scoped where update historically was: unrelated
// edits to legacy rows are not retroactively blocked by stored declaration or
// reserved-property defects. Status patches run the status-dependent gates;
// declaration-field patches also run the declaration gate when the stored status
// requires declarations. Reserved stored properties are ignored unless this patch
// writes a new non-null reserved key. db.UpdateThing keeps the stateful storage
// checks.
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
	thingType := before.Type
	if patch.Type != nil {
		thingType = *patch.Type
	}
	subtype := before.Subtype
	if patch.Subtype != nil {
		subtype = *patch.Subtype
	}
	outcome := before.Outcome
	if patch.Outcome != nil {
		outcome = patch.Outcome.Literal()
	}
	conditions := before.Conditions
	if patch.Conditions != nil {
		conditions = patch.Conditions.Literal()
	}
	priority := before.Priority
	if patch.Priority != nil {
		priority = *patch.Priority
	}
	properties := mergePropertiesForValidation(before.Properties, patch.Properties)

	merged := map[string]any{
		"title":      title,
		"body":       body,
		"type":       thingType,
		"outcome":    outcome,
		"conditions": conditions,
		"priority":   priority,
	}
	// Status-dependent gates are operation-scoped: an unrelated title/body/priority
	// edit on a legacy undeclared row should not need fresh declarations, and an
	// already-terminal row should not need fresh narration. Include status when
	// this patch supplies status (status and terminal-message gates), or when it
	// touches declaration fields on a status where declarations are required.
	if patchRequiresMergedStatus(status, patch) {
		merged["status"] = status
	}
	if subtype != "" || patch.Subtype != nil {
		merged["subtype"] = subtype
	}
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

func patchRequiresMergedStatus(status db.Status, patch db.UpdateParams) bool {
	if patch.Status != nil {
		return true
	}
	return (patch.Outcome != nil || patch.Conditions != nil) && slices.Contains(db.StatusesRequiringDeclaration(), string(status))
}

func mergePropertiesForValidation(before, patch map[string]json.RawMessage) map[string]json.RawMessage {
	if len(before) == 0 && patch == nil {
		return nil
	}
	out := make(map[string]json.RawMessage, len(before)+len(patch))
	for k, v := range before {
		if isReservedPropertyKey(k) {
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

func isReservedPropertyKey(key string) bool {
	return slices.Contains(db.ReservedPropertyKeys(), key)
}
