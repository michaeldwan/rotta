package db

import (
	"bytes"
	"encoding/json"
	"fmt"
	"time"

	"github.com/michaeldwan/things/internal/provenance"
	"zombiezen.com/go/sqlite"
)

// SetProperty upserts a single property. value must be a valid JSON literal;
// it is stored as TEXT in the value column.
func SetProperty(conn *sqlite.Conn, thingID, key string, value json.RawMessage) error {
	if key == "" {
		return &ValidationError{Field: "properties", Message: "key is required"}
	}
	if !json.Valid(value) {
		return &ValidationError{
			Field:   "properties." + key,
			Message: "invalid JSON value",
		}
	}
	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	err := Exec(conn,
		`INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by)
		 VALUES (?, ?, ?, ?, ?, NULL, NULL)
		 ON CONFLICT (thing_id, key) DO UPDATE SET
		   value = excluded.value,
		   updated_at = excluded.updated_at,
		   updated_by = excluded.updated_by,
		   deleted_at = NULL,
		   deleted_by = NULL`,
		thingID, key, string(value), nowMs, actor,
	)
	if err != nil {
		return fmt.Errorf("set property %q: %w", key, err)
	}
	return nil
}

// SetProperties applies a merge: JSON null deletes the key, anything else upserts.
// Caller is responsible for transactional scope.
func SetProperties(conn *sqlite.Conn, thingID string, props map[string]json.RawMessage) error {
	for k, v := range props {
		if isJSONNull(v) {
			if err := DeleteProperty(conn, thingID, k); err != nil {
				return err
			}
			continue
		}
		if err := SetProperty(conn, thingID, k, v); err != nil {
			return err
		}
	}
	return nil
}

// GetProperties returns all properties for a thing as a JSON-value map.
func GetProperties(conn *sqlite.Conn, thingID string) (map[string]json.RawMessage, error) {
	out := map[string]json.RawMessage{}
	err := Query(conn,
		"SELECT key, value FROM properties WHERE thing_id = ? AND deleted_at IS NULL ORDER BY key",
		func(stmt *sqlite.Stmt) error {
			out[stmt.ColumnText(0)] = json.RawMessage(stmt.ColumnText(1))
			return nil
		},
		thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("get properties: %w", err)
	}
	return out, nil
}

// DeleteProperty soft-deletes one property by stamping deleted_at. No-op if
// the property never existed. The soft-delete row is required for sync to
// propagate the deletion to other machines.
func DeleteProperty(conn *sqlite.Conn, thingID, key string) error {
	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	err := Exec(conn,
		`UPDATE properties SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?
		 WHERE thing_id = ? AND key = ? AND deleted_at IS NULL`,
		nowMs, actor, nowMs, actor, thingID, key)
	if err != nil {
		return fmt.Errorf("delete property %q: %w", key, err)
	}
	return nil
}

func isJSONNull(v json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(v), []byte("null"))
}
