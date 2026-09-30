package schema

import "maps"

// WithoutFileRefs returns a deep copy of s with every {"@file": path}
// alternative removed, for a surface that can't read files on the caller's
// behalf (MCP: the path would resolve against the server's working directory,
// not the caller's). A prose field's oneOf of string or file ref becomes the
// plain string branch.
func WithoutFileRefs(s map[string]any) map[string]any {
	out, _ := withoutFileRefs(s).(map[string]any)
	return out
}

func withoutFileRefs(v any) any {
	switch v := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for k, child := range v {
			out[k] = withoutFileRefs(child)
		}
		branches, ok := out["oneOf"].([]any)
		if !ok {
			return out
		}
		kept := make([]any, 0, len(branches))
		for _, b := range branches {
			if !isFileRefSchema(b) {
				kept = append(kept, b)
			}
		}
		if len(kept) == len(branches) {
			return out
		}
		delete(out, "oneOf")
		if len(kept) == 1 {
			// One branch left: fold it into the parent rather than keep a
			// one-way oneOf.
			maps.Copy(out, kept[0].(map[string]any))
			return out
		}
		out["oneOf"] = kept
		return out
	case []any:
		out := make([]any, len(v))
		for i, child := range v {
			out[i] = withoutFileRefs(child)
		}
		return out
	default:
		return v
	}
}

// isFileRefSchema reports whether s is the {"@file": path} object schema a
// prose field offers beside a plain string.
func isFileRefSchema(s any) bool {
	m, ok := s.(map[string]any)
	if !ok {
		return false
	}
	props, ok := m["properties"].(map[string]any)
	if !ok {
		return false
	}
	_, ok = props["@file"]
	return ok
}
