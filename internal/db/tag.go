package db

import (
	"slices"
	"strings"
	"unicode"
)

// disallowedTagRune reports runes a tag may not contain: control characters
// (category Cc) and invisible format characters (category Cf, e.g. the
// right-to-left override U+202E).
func disallowedTagRune(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
}

// NormalizeTags canonicalizes a set of user-supplied tag labels.
func NormalizeTags(tags []string) ([]string, error) {
	seen := make(map[string]struct{}, len(tags))
	out := make([]string, 0, len(tags))
	for _, tag := range tags {
		// Reject commas (the display/CSV separator), control characters, and
		// invisible format characters like the bidi overrides (category Cf), which
		// would silently reorder a tag in the TUI/web rail.
		if strings.Contains(tag, ",") || strings.IndexFunc(tag, disallowedTagRune) >= 0 {
			return nil, &ValidationError{Field: "tags", Message: "tags cannot contain commas, control characters, or invisible formatting characters"}
		}
		tag = strings.ToLower(strings.Join(strings.Fields(tag), "-"))
		if tag == "" {
			return nil, &ValidationError{Field: "tags", Message: "tags cannot be empty"}
		}
		if _, ok := seen[tag]; ok {
			continue
		}
		seen[tag] = struct{}{}
		out = append(out, tag)
	}
	slices.Sort(out)
	return out, nil
}
