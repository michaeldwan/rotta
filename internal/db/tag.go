package db

import (
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/michaeldwan/things/internal/provenance"
	"zombiezen.com/go/sqlite"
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

// SetTags replaces a thing's live tag set.
func SetTags(conn *sqlite.Conn, thingID string, tags []string) error {
	tags, err := NormalizeTags(tags)
	if err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	for _, tag := range tags {
		if err := Exec(conn, `INSERT INTO tags (thing_id, tag, updated_at, updated_by, deleted_at, deleted_by)
			VALUES (?, ?, ?, ?, NULL, NULL)
			ON CONFLICT (thing_id, tag) DO UPDATE SET updated_at = excluded.updated_at, updated_by = excluded.updated_by, deleted_at = NULL, deleted_by = NULL`, thingID, tag, now, actor); err != nil {
			return fmt.Errorf("set tag %q: %w", tag, err)
		}
	}
	if len(tags) == 0 {
		return tombstoneTags(conn, thingID, now, actor)
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?, ", len(tags)), ", ")
	args := make([]any, 0, len(tags)+4)
	args = append(args, now, actor, now, actor, thingID)
	for _, tag := range tags {
		args = append(args, tag)
	}
	if err := Exec(conn, `UPDATE tags SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?
		WHERE thing_id = ? AND deleted_at IS NULL AND tag NOT IN (`+placeholders+")", args...); err != nil {
		return fmt.Errorf("remove omitted tags: %w", err)
	}
	return nil
}

func GetTags(conn *sqlite.Conn, thingID string) ([]string, error) {
	tags := []string{}
	if err := Query(conn, "SELECT tag FROM tags WHERE thing_id = ? AND deleted_at IS NULL ORDER BY tag", func(stmt *sqlite.Stmt) error {
		tags = append(tags, stmt.ColumnText(0))
		return nil
	}, thingID); err != nil {
		return nil, fmt.Errorf("get tags: %w", err)
	}
	return tags, nil
}

func tombstoneTags(conn *sqlite.Conn, thingID string, now int64, actor string) error {
	query := `UPDATE tags SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ? WHERE thing_id = ? AND deleted_at IS NULL`
	if err := Exec(conn, query, now, actor, now, actor, thingID); err != nil {
		return fmt.Errorf("tombstone tags: %w", err)
	}
	return nil
}
