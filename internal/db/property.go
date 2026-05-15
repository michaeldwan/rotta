package db

import (
	"bytes"
	"encoding/json"
	"fmt"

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
	err := Exec(conn,
		`INSERT INTO properties (thing_id, key, value) VALUES (?, ?, ?)
		 ON CONFLICT (thing_id, key) DO UPDATE SET value = excluded.value`,
		thingID, key, string(value),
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
		"SELECT key, value FROM properties WHERE thing_id = ? ORDER BY key",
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

// DeleteProperty removes one property. No-op if absent.
func DeleteProperty(conn *sqlite.Conn, thingID, key string) error {
	err := Exec(conn, "DELETE FROM properties WHERE thing_id = ? AND key = ?", thingID, key)
	if err != nil {
		return fmt.Errorf("delete property %q: %w", key, err)
	}
	return nil
}

func isJSONNull(v json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(v), []byte("null"))
}
