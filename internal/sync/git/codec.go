// Package git is the v1 sync engine: git transport with NDJSON wire format.
//
// The codec converts between a SQLite DB and seven canonical files:
//
//	things.ndjson      properties.ndjson      edges.ndjson
//	comments.ndjson    changes.ndjson         facets.ndjson
//	meta.json
//
// All NDJSON rows are byte-deterministic: sorted by PK, fixed key order per
// table, ISO8601 ms timestamps, NULL keys omitted, no internal whitespace,
// final newline. Two machines holding the same logical state produce
// byte-identical output — the golden-file test in codec_test.go locks that in.
//
// changes.ndjson carries the append-only audit trail; it merges by ID
// (insert-if-missing, never overwrite). facets.ndjson carries spine-key
// declarations and merges LWW on key, same rule as properties/edges.
// comments.ndjson carries the standalone comments table and merges LWW on id
// with a deleted_at tombstone — same rule as properties, keyed by id.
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

// WireSchemaVersion is the one source of truth for the git wire-format version.
// Export stamps it into meta.json and the engine defaults its Config to it; a
// pull refuses any remote on a different version (see checkSchemaVersion). Bump
// it in lockstep whenever a migration changes stored *values* (not just additive
// columns, which round-trip safely across versions).
//
// 4: status enum migrated from open|active|verified to the
// observed|planned|active|submitted progression (migration 013). The wire keys
// are unchanged, but the status *values* are not interchangeable with a pre-4
// binary, so cross-version merges are refused.
//
// 5: type taxonomy collapsed from issue|plan|task|note to work|decision|
// commentary (migration 014). type *values* (and the note→subtype remap) are
// not interchangeable with a pre-5 binary, so cross-version merges are refused.
//
// 6: record types collapsed to a single `comment` — decision|commentary both
// rewritten to comment (migration 018). type *values* are not interchangeable
// with a pre-6 binary, so cross-version merges are refused.
//
// 7: comments moved out of `things` into a standalone `comments` table
// (migration 019). A pre-7 binary stores comments as type='comment' things rows
// that a v7 binary no longer recognizes, and vice versa, so cross-version merges
// are refused. comments.ndjson is the new synced file.
const WireSchemaVersion = 7

// rowKey lists fields in the canonical wire order for a table. Lock these in.
// commentsKeys mirrors the comments-table DDL column order (migration 019).
var (
	thingsKeys     = []string{"id", "updated_at", "updated_by", "title", "body", "status", "type", "subtype", "created_at", "outcome", "conditions"}
	propertiesKeys = []string{"thing_id", "key", "updated_at", "updated_by", "deleted_at", "deleted_by", "value"}
	edgesKeys      = []string{"source_id", "target_id", "type", "updated_at", "updated_by", "deleted_at", "deleted_by", "reason", "created_at", "created_by"}
	changesKeys    = []string{"id", "created_at", "subject_kind", "thing_id", "edge_source_id", "edge_target_id", "edge_type", "actor", "session", "op", "diff", "message", "context"}
	facetsKeys     = []string{"key", "updated_at", "updated_by", "deleted_at", "deleted_by", "multi_value", "auto_populate", "created_at"}
	commentsKeys   = []string{"id", "thing_id", "title", "body", "scope", "created_at", "created_by", "session", "updated_at", "updated_by", "deleted_at"}
)

// Files is the in-memory result of an export.
type Files struct {
	Things, Properties, Edges, Comments, Changes, Facets []byte
	Meta                                                 []byte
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
		`SELECT id, title, body, status, type, subtype, created_at, updated_at, updated_by, outcome, conditions FROM things ORDER BY id`,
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
	if f.Comments, err = exportTable(conn,
		`SELECT id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, deleted_at FROM comments ORDER BY id`,
		commentsKeys, scanCommentsRow); err != nil {
		return nil, fmt.Errorf("export comments: %w", err)
	}
	if f.Changes, err = exportTable(conn,
		`SELECT id, created_at, subject_kind, thing_id, edge_source_id, edge_target_id, edge_type, actor, session, op, diff, message, context FROM changes ORDER BY created_at, id`,
		changesKeys, scanChangesRow); err != nil {
		return nil, fmt.Errorf("export changes: %w", err)
	}
	if f.Facets, err = exportTable(conn,
		`SELECT key, multi_value, auto_populate, created_at, updated_at, updated_by, deleted_at, deleted_by FROM facets ORDER BY key`,
		facetsKeys, scanFacetsRow); err != nil {
		return nil, fmt.Errorf("export facets: %w", err)
	}
	_ = exportedAt
	_ = actorID
	meta := Meta{SchemaVersion: WireSchemaVersion}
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
		"subtype":    textOrNil(stmt, 5),
		"created_at": db.FormatMS(stmt.ColumnInt64(6)),
		"updated_at": db.FormatMS(stmt.ColumnInt64(7)),
		"updated_by": stmt.ColumnText(8),
		// outcome / conditions are nullable: omit-on-wire ↔ NULL, same as subtype.
		"outcome":    textOrNil(stmt, 9),
		"conditions": textOrNil(stmt, 10),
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

func scanCommentsRow(stmt *sqlite.Stmt) map[string]any {
	// created_at/updated_at/deleted_at are INTEGER epoch-ms; ColumnInt64 reads
	// them so they wire as the same ISO ms strings every other table uses.
	// thing_id (floating) and deleted_at (live) are nullable.
	return map[string]any{
		"id":         stmt.ColumnText(0),
		"thing_id":   textOrNil(stmt, 1),
		"title":      stmt.ColumnText(2),
		"body":       stmt.ColumnText(3),
		"scope":      json.RawMessage(stmt.ColumnText(4)),
		"created_at": db.FormatMS(stmt.ColumnInt64(5)),
		"created_by": stmt.ColumnText(6),
		"session":    stmt.ColumnText(7),
		"updated_at": db.FormatMS(stmt.ColumnInt64(8)),
		"updated_by": stmt.ColumnText(9),
		"deleted_at": msStringOrNil(stmt, 10),
	}
}

func scanChangesRow(stmt *sqlite.Stmt) map[string]any {
	row := map[string]any{
		"id":             stmt.ColumnText(0),
		"created_at":     db.FormatMS(stmt.ColumnInt64(1)),
		"subject_kind":   stmt.ColumnText(2),
		"thing_id":       textOrNil(stmt, 3),
		"edge_source_id": textOrNil(stmt, 4),
		"edge_target_id": textOrNil(stmt, 5),
		"edge_type":      textOrNil(stmt, 6),
		"actor":          stmt.ColumnText(7),
		"op":             stmt.ColumnText(9),
		"diff":           json.RawMessage(stmt.ColumnText(10)),
		"context":        json.RawMessage(stmt.ColumnText(12)),
	}
	// session and message are omitted from the wire when empty, keeping the
	// common no-session / no-message rows compact. strField defaults absent keys
	// to "" on import.
	if s := stmt.ColumnText(8); s != "" {
		row["session"] = s
	}
	if msg := stmt.ColumnText(11); msg != "" {
		row["message"] = msg
	}
	return row
}

func scanFacetsRow(stmt *sqlite.Stmt) map[string]any {
	row := map[string]any{
		"key":         stmt.ColumnText(0),
		"multi_value": stmt.ColumnInt64(1) != 0,
		"created_at":  db.FormatMS(stmt.ColumnInt64(3)),
		"updated_at":  db.FormatMS(stmt.ColumnInt64(4)),
		"updated_by":  stmt.ColumnText(5),
		"deleted_at":  msStringOrNil(stmt, 6),
		"deleted_by":  textOrNil(stmt, 7),
	}
	if ap := stmt.ColumnText(2); ap != "" {
		row["auto_populate"] = ap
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
		if err := importTable(conn, files.Comments, "comments", commentsKeys, insertCommentRow); err != nil {
			return fmt.Errorf("import comments: %w", err)
		}
		if err := importTable(conn, files.Changes, "changes", changesKeys, insertChangeRow); err != nil {
			return fmt.Errorf("import changes: %w", err)
		}
		if err := importTable(conn, files.Facets, "facets", facetsKeys, insertFacetRow); err != nil {
			return fmt.Errorf("import facets: %w", err)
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
	// type defaults to 'work' for a row that omits it. In practice every
	// same-version (schema 5) wire row carries a type, and cross-version pulls
	// are refused, so this is a belt-and-suspenders fallback to a valid type.
	thingType := strField(row, "type")
	if thingType == "" {
		thingType = db.ThingTypeWork
	}
	// subtype / outcome / conditions are nullable: omit-on-wire ↔ NULL.
	nullableText := func(key string) any {
		raw, ok := row[key]
		if !ok || string(raw) == "null" {
			return nil
		}
		var s string
		if err := json.Unmarshal(raw, &s); err == nil && s != "" {
			return s
		}
		return nil
	}
	return db.Exec(conn,
		"INSERT INTO things (id, title, body, status, type, subtype, created_at, updated_at, updated_by, outcome, conditions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		strField(row, "id"), strField(row, "title"), strField(row, "body"),
		strField(row, "status"), thingType, nullableText("subtype"), createdMs, updatedMs, strField(row, "updated_by"),
		nullableText("outcome"), nullableText("conditions"))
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

func insertCommentRow(conn *sqlite.Conn, row map[string]json.RawMessage) error {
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
	scopeRaw := row["scope"]
	if len(scopeRaw) == 0 {
		scopeRaw = json.RawMessage(`[]`)
	}
	// thing_id is nullable (a floating comment omits it). created_at/updated_at/
	// deleted_at are INTEGER epoch-ms; binding the int64 stores them directly.
	return db.Exec(conn,
		"INSERT INTO comments (id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		strField(row, "id"), optStrField(row, "thing_id"), strField(row, "title"), strField(row, "body"), string(scopeRaw),
		createdMs, strField(row, "created_by"), strField(row, "session"), updatedMs, strField(row, "updated_by"), deletedMs)
}

func insertChangeRow(conn *sqlite.Conn, row map[string]json.RawMessage) error {
	createdMs, err := msField(row, "created_at")
	if err != nil {
		return err
	}
	diff := row["diff"]
	if len(diff) == 0 {
		diff = json.RawMessage(`{}`)
	}
	ctxRaw := row["context"]
	if len(ctxRaw) == 0 {
		ctxRaw = json.RawMessage(`{}`)
	}
	subjectKind := strField(row, "subject_kind")
	var thingArg, srcArg, tgtArg, typeArg any
	switch subjectKind {
	case "thing":
		thingArg = strField(row, "thing_id")
	case "edge":
		srcArg = strField(row, "edge_source_id")
		tgtArg = strField(row, "edge_target_id")
		typeArg = strField(row, "edge_type")
	}
	// Insert-if-missing. Changes are immutable: an ID that already exists
	// locally is the same row we already have.
	return db.Exec(conn,
		`INSERT INTO changes
		   (id, subject_kind, thing_id, edge_source_id, edge_target_id, edge_type, actor, session, op, diff, message, context, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO NOTHING`,
		strField(row, "id"), subjectKind, thingArg, srcArg, tgtArg, typeArg,
		strField(row, "actor"), strField(row, "session"), strField(row, "op"), string(diff),
		strField(row, "message"), string(ctxRaw), createdMs,
	)
}

func insertFacetRow(conn *sqlite.Conn, row map[string]json.RawMessage) error {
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
	multi := 0
	if v, ok := row["multi_value"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err != nil {
			return fmt.Errorf("multi_value: %w", err)
		}
		if b {
			multi = 1
		}
	}
	auto := optStrField(row, "auto_populate")
	// Import targets a freshly-migrated DB whose facets table is pre-seeded.
	// On collision the wire row wins — it carries the authoritative LWW
	// timestamps and tombstones from the source machine.
	return db.Exec(conn,
		`INSERT INTO facets (key, multi_value, auto_populate, created_at, updated_at, updated_by, deleted_at, deleted_by)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET
		   multi_value   = excluded.multi_value,
		   auto_populate = excluded.auto_populate,
		   created_at    = excluded.created_at,
		   updated_at    = excluded.updated_at,
		   updated_by    = excluded.updated_by,
		   deleted_at    = excluded.deleted_at,
		   deleted_by    = excluded.deleted_by`,
		strField(row, "key"), multi, auto, createdMs, updatedMs,
		strField(row, "updated_by"), deletedMs, optStrField(row, "deleted_by"))
}

// WriteFiles writes the six wire files into dir.
func (f *Files) WriteFiles(dir string) error {
	for _, e := range []struct {
		name string
		data []byte
	}{
		{"things.ndjson", f.Things},
		{"properties.ndjson", f.Properties},
		{"edges.ndjson", f.Edges},
		{"comments.ndjson", f.Comments},
		{"changes.ndjson", f.Changes},
		{"facets.ndjson", f.Facets},
		{"meta.json", f.Meta},
	} {
		if err := os.WriteFile(dir+"/"+e.name, e.data, 0o644); err != nil {
			return err
		}
	}
	return nil
}
