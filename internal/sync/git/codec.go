// Package git is the v1 sync engine: git transport with NDJSON wire format.
//
// The codec converts between a SQLite DB and four canonical files:
//
//	things.ndjson      properties.ndjson      edges.ndjson      meta.json
//
// All NDJSON rows are byte-deterministic: sorted by PK, fixed key order per
// table, ISO8601 ms timestamps, NULL keys omitted, no internal whitespace,
// final newline. Two machines holding the same logical state produce
// byte-identical output — the golden-file test in codec_test.go locks that in.
package git

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"

	"github.com/michaeldwan/things/internal/db"
)

// Meta is what goes into meta.json. SchemaVersion gates cross-binary upgrades;
// older binaries refuse newer snapshots.
//
// We deliberately exclude exported_at / exporter_actor from the wire format,
// even though docs/sync.md mentions them: including a per-push timestamp
// breaks tree-equality based "nothing changed" detection. The audit trail
// lives in git commit metadata (commit message + author) instead.
type Meta struct {
	SchemaVersion int `json:"schema_version"`
}

// rowKey lists fields in the canonical wire order for a table. Lock these in.
var (
	thingsKeys     = []string{"id", "updated_at", "updated_by", "title", "body", "status", "type", "created_at"}
	propertiesKeys = []string{"thing_id", "key", "updated_at", "updated_by", "deleted_at", "deleted_by", "value"}
	edgesKeys      = []string{"source_id", "target_id", "type", "updated_at", "updated_by", "deleted_at", "deleted_by", "reason", "created_at", "created_by"}
)

// Files is the in-memory result of an export.
type Files struct {
	Things, Properties, Edges []byte
	Meta                      []byte
}

// Export reads the DB and produces the four wire files. actorID is recorded
// in meta.json as the exporter.
func Export(ctx context.Context, database *db.DB, actorID, exportedAt string) (*Files, error) {
	conn, err := database.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer database.Put(conn)

	var f Files
	if f.Things, err = exportTable(conn,
		`SELECT id, title, body, status, type, created_at, updated_at, updated_by FROM things ORDER BY id`,
		thingsKeys, scanThingsRow); err != nil {
		return nil, fmt.Errorf("export things: %w", err)
	}
	if f.Properties, err = exportTable(conn,
		`SELECT thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by FROM properties ORDER BY thing_id, key`,
		propertiesKeys, scanPropertiesRow); err != nil {
		return nil, fmt.Errorf("export properties: %w", err)
	}
	if f.Edges, err = exportTable(conn,
		`SELECT source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by FROM edges ORDER BY source_id, target_id, type`,
		edgesKeys, scanEdgesRow); err != nil {
		return nil, fmt.Errorf("export edges: %w", err)
	}
	_ = exportedAt
	_ = actorID
	meta := Meta{SchemaVersion: 2}
	mb, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return nil, err
	}
	f.Meta = append(mb, '\n')
	return &f, nil
}

type rowScanner func(stmt *sqlite.Stmt) map[string]any

func exportTable(conn *sqlite.Conn, q string, keys []string, scan rowScanner) ([]byte, error) {
	var buf bytes.Buffer
	err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			row := scan(stmt)
			line, err := encodeOrdered(keys, row)
			if err != nil {
				return err
			}
			buf.Write(line)
			buf.WriteByte('\n')
			return nil
		},
	})
	if err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// encodeOrdered marshals values in `keys` order, omitting nil. Timestamps
// (any int64-typed value in updated_at/deleted_at) are emitted as ISO ms
// strings. Reuses minimal hand-rolled JSON encoding to control formatting
// precisely — encoding/json does not preserve key order in maps.
func encodeOrdered(keys []string, row map[string]any) ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	first := true
	for _, k := range keys {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		if !first {
			b.WriteByte(',')
		}
		first = false
		// key
		kb, _ := json.Marshal(k)
		b.Write(kb)
		b.WriteByte(':')
		// value
		switch x := v.(type) {
		case string:
			sb, _ := json.Marshal(x)
			b.Write(sb)
		case int64:
			b.WriteString(strconv.FormatInt(x, 10))
		case int:
			b.WriteString(strconv.Itoa(x))
		case bool:
			if x {
				b.WriteString("true")
			} else {
				b.WriteString("false")
			}
		case json.RawMessage:
			// Used for properties.value (already JSON). Pass through.
			b.Write(x)
		default:
			vb, err := json.Marshal(x)
			if err != nil {
				return nil, err
			}
			b.Write(vb)
		}
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// optMSString wraps an int64 ms timestamp as the canonical ISO string, or nil
// if the column is NULL (signalled by 0 when not nullable, ColumnType for nullable).
func msStringOrNil(stmt *sqlite.Stmt, idx int) any {
	if stmt.ColumnType(idx) == sqlite.TypeNull {
		return nil
	}
	return db.FormatMS(stmt.ColumnInt64(idx))
}

func textOrNil(stmt *sqlite.Stmt, idx int) any {
	if stmt.ColumnType(idx) == sqlite.TypeNull {
		return nil
	}
	return stmt.ColumnText(idx)
}

func scanThingsRow(stmt *sqlite.Stmt) map[string]any {
	return map[string]any{
		"id":         stmt.ColumnText(0),
		"title":      stmt.ColumnText(1),
		"body":       stmt.ColumnText(2),
		"status":     stmt.ColumnText(3),
		"type":       stmt.ColumnText(4),
		"created_at": db.FormatMS(stmt.ColumnInt64(5)),
		"updated_at": db.FormatMS(stmt.ColumnInt64(6)),
		"updated_by": stmt.ColumnText(7),
	}
}

func scanPropertiesRow(stmt *sqlite.Stmt) map[string]any {
	row := map[string]any{
		"thing_id":   stmt.ColumnText(0),
		"key":        stmt.ColumnText(1),
		"value":      json.RawMessage(stmt.ColumnText(2)),
		"updated_at": db.FormatMS(stmt.ColumnInt64(3)),
		"updated_by": stmt.ColumnText(4),
		"deleted_at": msStringOrNil(stmt, 5),
		"deleted_by": textOrNil(stmt, 6),
	}
	return row
}

func scanEdgesRow(stmt *sqlite.Stmt) map[string]any {
	return map[string]any{
		"source_id":  stmt.ColumnText(0),
		"target_id":  stmt.ColumnText(1),
		"type":       stmt.ColumnText(2),
		"reason":     textOrNil(stmt, 3),
		"created_at": db.FormatMS(stmt.ColumnInt64(4)),
		"created_by": stmt.ColumnText(5),
		"updated_at": db.FormatMS(stmt.ColumnInt64(6)),
		"updated_by": stmt.ColumnText(7),
		"deleted_at": msStringOrNil(stmt, 8),
		"deleted_by": textOrNil(stmt, 9),
	}
}

// Import reads NDJSON streams and inserts the rows into the given DB. The
// caller is responsible for opening (and migrating) the DB; Import does not
// truncate — it inserts on top of whatever's there, which makes it usable for
// loading a fresh Snapshot or for re-running tests.
func Import(ctx context.Context, database *db.DB, files *Files) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	return db.WithTx(conn, func() error {
		if err := importTable(conn, files.Things, "things", thingsKeys, insertThingRow); err != nil {
			return fmt.Errorf("import things: %w", err)
		}
		if err := importTable(conn, files.Properties, "properties", propertiesKeys, insertPropertyRow); err != nil {
			return fmt.Errorf("import properties: %w", err)
		}
		if err := importTable(conn, files.Edges, "edges", edgesKeys, insertEdgeRow); err != nil {
			return fmt.Errorf("import edges: %w", err)
		}
		return nil
	})
}

type rowInserter func(conn *sqlite.Conn, row map[string]json.RawMessage) error

func importTable(conn *sqlite.Conn, raw []byte, _ string, _ []string, insert rowInserter) error {
	r := bufio.NewReader(bytes.NewReader(raw))
	lineNo := 0
	for {
		line, err := r.ReadBytes('\n')
		if len(line) > 0 {
			lineNo++
			trim := bytes.TrimSpace(line)
			if len(trim) == 0 {
				continue
			}
			var row map[string]json.RawMessage
			if err := json.Unmarshal(trim, &row); err != nil {
				return fmt.Errorf("line %d: %w", lineNo, err)
			}
			if err := insert(conn, row); err != nil {
				return fmt.Errorf("line %d: %w", lineNo, err)
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// parseISOms parses a canonical "2006-01-02T15:04:05.000Z" back to epoch ms.
func parseISOms(s string) (int64, error) {
	t, err := timeParseISOms(s)
	if err != nil {
		return 0, err
	}
	return t, nil
}

func msField(row map[string]json.RawMessage, key string) (int64, error) {
	v, ok := row[key]
	if !ok || string(v) == "null" {
		return 0, nil
	}
	var s string
	if err := json.Unmarshal(v, &s); err != nil {
		return 0, fmt.Errorf("%s: %w", key, err)
	}
	if s == "" {
		return 0, nil
	}
	return parseISOms(s)
}

func optMSField(row map[string]json.RawMessage, key string) (any, error) {
	if _, ok := row[key]; !ok {
		return nil, nil
	}
	ms, err := msField(row, key)
	if err != nil {
		return nil, err
	}
	if ms == 0 {
		return nil, nil
	}
	return ms, nil
}

func strField(row map[string]json.RawMessage, key string) string {
	v, ok := row[key]
	if !ok {
		return ""
	}
	var s string
	_ = json.Unmarshal(v, &s)
	return s
}

func optStrField(row map[string]json.RawMessage, key string) any {
	v, ok := row[key]
	if !ok {
		return nil
	}
	var s string
	if err := json.Unmarshal(v, &s); err != nil {
		return nil
	}
	return s
}

func insertThingRow(conn *sqlite.Conn, row map[string]json.RawMessage) error {
	createdMs, err := msField(row, "created_at")
	if err != nil {
		return err
	}
	updatedMs, err := msField(row, "updated_at")
	if err != nil {
		return err
	}
	// type defaults to 'task' for rows from a pre-T2 wire format that omits it.
	thingType := strField(row, "type")
	if thingType == "" {
		thingType = db.ThingTypeTask
	}
	return db.Exec(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		strField(row, "id"), strField(row, "title"), strField(row, "body"),
		strField(row, "status"), thingType, createdMs, updatedMs, strField(row, "updated_by"))
}

func insertPropertyRow(conn *sqlite.Conn, row map[string]json.RawMessage) error {
	updatedMs, err := msField(row, "updated_at")
	if err != nil {
		return err
	}
	deletedMs, err := optMSField(row, "deleted_at")
	if err != nil {
		return err
	}
	valueRaw := row["value"]
	if len(valueRaw) == 0 {
		valueRaw = json.RawMessage(`{}`)
	}
	return db.Exec(conn,
		"INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
		strField(row, "thing_id"), strField(row, "key"), string(valueRaw),
		updatedMs, strField(row, "updated_by"), deletedMs, optStrField(row, "deleted_by"))
}

func insertEdgeRow(conn *sqlite.Conn, row map[string]json.RawMessage) error {
	createdMs, err := msField(row, "created_at")
	if err != nil {
		return err
	}
	updatedMs, err := msField(row, "updated_at")
	if err != nil {
		return err
	}
	deletedMs, err := optMSField(row, "deleted_at")
	if err != nil {
		return err
	}
	return db.Exec(conn,
		"INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		strField(row, "source_id"), strField(row, "target_id"), strField(row, "type"),
		optStrField(row, "reason"), createdMs, strField(row, "created_by"),
		updatedMs, strField(row, "updated_by"), deletedMs, optStrField(row, "deleted_by"))
}

// WriteFiles writes the four wire files into dir.
func (f *Files) WriteFiles(dir string) error {
	for _, e := range []struct {
		name string
		data []byte
	}{
		{"things.ndjson", f.Things},
		{"properties.ndjson", f.Properties},
		{"edges.ndjson", f.Edges},
		{"meta.json", f.Meta},
	} {
		if err := os.WriteFile(dir+"/"+e.name, e.data, 0o644); err != nil {
			return err
		}
	}
	return nil
}
