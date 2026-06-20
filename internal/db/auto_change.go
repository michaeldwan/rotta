package db

import (
	"bytes"
	"encoding/json"
)

// buildCreateDiff returns the full-state diff for a newly created thing.
// All four fields are present even when empty. Properties contains only the
// non-deleted entries supplied at create.
func buildCreateDiff(t Thing, props map[string]json.RawMessage) json.RawMessage {
	fields := map[string]any{
		"title":  oldNew(nil, jsonString(t.Title)),
		"body":   oldNew(nil, jsonString(t.Body)),
		"status": oldNew(nil, jsonString(t.Status)),
		"type":   oldNew(nil, jsonString(t.Type)),
	}
	if t.Subtype != "" {
		fields["subtype"] = oldNew(nil, jsonString(t.Subtype))
	}
	if t.Outcome != "" {
		fields["outcome"] = oldNew(nil, jsonString(t.Outcome))
	}
	if t.Conditions != "" {
		fields["conditions"] = oldNew(nil, jsonString(t.Conditions))
	}
	out := map[string]any{"fields": fields}
	propsDiff := map[string]any{}
	for k, v := range props {
		if isJSONNull(v) {
			continue
		}
		propsDiff[k] = map[string]any{
			"action": "set",
			"old":    nil,
			"new":    json.RawMessage(v),
		}
	}
	if len(propsDiff) > 0 {
		out["properties"] = propsDiff
	}
	b, _ := json.Marshal(out)
	return b
}

// buildUpdateDiff returns the diff between before-state and the params applied.
// Only touched fields and changed properties are included.
func buildUpdateDiff(before Thing, p UpdateParams) json.RawMessage {
	fields := map[string]any{}
	if p.Title != nil && *p.Title != before.Title {
		fields["title"] = oldNew(jsonString(before.Title), jsonString(*p.Title))
	}
	if p.Body != nil && *p.Body != before.Body {
		fields["body"] = oldNew(jsonString(before.Body), jsonString(*p.Body))
	}
	if p.Status != nil && *p.Status != before.Status {
		fields["status"] = oldNew(jsonString(before.Status), jsonString(*p.Status))
	}
	if p.Type != nil && *p.Type != before.Type {
		fields["type"] = oldNew(jsonString(before.Type), jsonString(*p.Type))
	}
	if p.Subtype != nil && *p.Subtype != before.Subtype {
		var oldV, newV any
		if before.Subtype != "" {
			oldV = jsonString(before.Subtype)
		}
		if *p.Subtype != "" {
			newV = jsonString(*p.Subtype)
		}
		fields["subtype"] = oldNew(oldV, newV)
	}
	if p.Outcome != nil && *p.Outcome != before.Outcome {
		var oldV, newV any
		if before.Outcome != "" {
			oldV = jsonString(before.Outcome)
		}
		if *p.Outcome != "" {
			newV = jsonString(*p.Outcome)
		}
		fields["outcome"] = oldNew(oldV, newV)
	}
	if p.Conditions != nil && *p.Conditions != before.Conditions {
		var oldV, newV any
		if before.Conditions != "" {
			oldV = jsonString(before.Conditions)
		}
		if *p.Conditions != "" {
			newV = jsonString(*p.Conditions)
		}
		fields["conditions"] = oldNew(oldV, newV)
	}

	propsDiff := map[string]any{}
	for k, v := range p.Properties {
		old := before.Properties[k]
		if isJSONNull(v) {
			if old == nil {
				continue
			}
			propsDiff[k] = map[string]any{
				"action": "delete",
				"old":    json.RawMessage(old),
				"new":    nil,
			}
			continue
		}
		if bytes.Equal(old, v) {
			continue
		}
		propsDiff[k] = map[string]any{
			"action": "set",
			"old":    json.RawMessage(old),
			"new":    json.RawMessage(v),
		}
	}

	out := map[string]any{}
	if len(fields) > 0 {
		out["fields"] = fields
	}
	if len(propsDiff) > 0 {
		out["properties"] = propsDiff
	}
	b, _ := json.Marshal(out)
	return b
}

// buildEdgeDiff builds the link/unlink diff. action is "link" or "unlink";
// for unlink the reason transitions from its value to null.
func buildEdgeDiff(e Edge, action string) json.RawMessage {
	var reason map[string]any
	if action == "unlink" {
		reason = oldNew(jsonString(e.Reason), nil)
	} else {
		reason = oldNew(nil, jsonString(e.Reason))
	}
	edge := map[string]any{
		"action":    action,
		"source_id": e.SourceID,
		"target_id": e.TargetID,
		"type":      e.Type,
		"reason":    reason,
	}
	b, _ := json.Marshal(map[string]any{"edge": edge})
	return b
}

func oldNew(oldV, newV any) map[string]any {
	return map[string]any{"old": oldV, "new": newV}
}

func jsonString[T ~string](s T) json.RawMessage {
	b, _ := json.Marshal(string(s))
	return b
}
