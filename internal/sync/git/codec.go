// Package git is the v1 sync engine: git transport with NDJSON wire format.
//
// The codec converts between a SQLite DB and seven canonical files:
//
//	things.ndjson      properties.ndjson      edges.ndjson
//	comments.ndjson    changes.ndjson         facets.ndjson
//	meta.json
//
// The codec is GENERIC: column order and names come from the live schema
// (PRAGMA table_info), not hand-maintained lists. Only the handful of columns
// that need special wire handling are declared (timestamps, raw-JSON columns,
// the one bool, the omit-when-empty columns). Adding a column to a synced table
// requires no codec change — it rides the wire automatically.
//
// All NDJSON rows are byte-deterministic: columns in schema order, rows sorted
// by primary key, ISO8601 ms timestamps, NULL/absent keys omitted, no internal
// whitespace, final newline. Two machines holding the same logical state produce
// byte-identical output — the round-trip and determinism tests in codec_test.go
// lock that in.
//
// changes.ndjson carries the append-only audit trail; it merges by ID
// (insert-if-missing, never overwrite). facets.ndjson carries spine-key
// declarations and merges LWW on key, same rule as properties/edges; on import
// the wire row supersedes the init seed (ON CONFLICT DO UPDATE). comments.ndjson
// carries the standalone comments table and merges LWW on id with a deleted_at
// tombstone — same rule as properties, keyed by id.
//
// The wire schema version is the DB's PRAGMA user_version (see db.SchemaVersion);
// Export stamps it into meta.json. On Pull an older remote is forward-migrated
// to the local version and a newer one is refused (see Engine.Pull).
package git

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"

	"github.com/michaeldwan/things/internal/db"
)

// Meta is what goes into meta.json. SchemaVersion gates cross-binary upgrades;
// a pull refuses any remote on a different version.
//
// We deliberately exclude exported_at / exporter_actor from the wire format,
// even though docs/sync.md mentions them: including a per-push timestamp
// breaks tree-equality based "nothing changed" detection. The audit trail
// lives in git commit metadata (commit message + author) instead.
type Meta struct {
	SchemaVersion int `json:"schema_version"`
}

// Declared per-column wire treatments. Everything not named here is a plain
// column: emitted as a JSON string when non-NULL, omitted when NULL, with NOT
// NULL columns (per PRAGMA table_info) always emitted even when empty.

// rawJSONCols hold TEXT that is already JSON; emit it unquoted and import it
// verbatim (no double-encoding). Keyed "table.column".
var rawJSONCols = map[string]bool{
	"properties.value": true,
	"comments.scope":   true,
	"changes.diff":     true,
	"changes.context":  true,
}

// boolCols are INTEGER 0/1 stored, true/false on the wire. Keyed "table.column".
var boolCols = map[string]bool{
	"facets.multi_value": true,
}

// omitEmptyCols are NOT NULL TEXT columns (DEFAULT ”) omitted from the wire
// when empty, keeping the common no-session / no-message rows compact. Keyed
// "table.column".
var omitEmptyCols = map[string]bool{
	"changes.session": true,
	"changes.message": true,
}

// timestampCols are epoch-ms columns rendered as ISO ms strings. Matched by bare
// column name because the convention holds across every table.
var timestampCols = map[string]bool{
	"created_at": true,
	"updated_at": true,
	"deleted_at": true,
}

// conflictPolicy is how an imported row resolves against an existing one.
type conflictPolicy int

const (
	// conflictReplace is a plain INSERT — import targets a table the snapshot
	// hasn't otherwise populated, so no row collides.
	conflictReplace conflictPolicy = iota
	// conflictIgnore keeps the existing row (changes are immutable; an ID we
	// already hold is the same row).
	conflictIgnore
	// conflictUpdate lets the wire row supersede an existing one — used for
	// facets, whose rows the init pre-seeds.
	conflictUpdate
)

// tableSpec names a synced table and its import conflict resolution. Everything
// else (columns, order, primary key) is read from the live schema.
type tableSpec struct {
	name     string
	conflict conflictPolicy
}

// syncedTables is the wire order. Each table's columns and PK come from PRAGMA
// table_info at runtime.
var syncedTables = []tableSpec{
	{"things", conflictReplace},
	{"properties", conflictReplace},
	{"edges", conflictReplace},
	{"comments", conflictReplace},
	{"changes", conflictIgnore},
	{"facets", conflictUpdate},
}

// Files is the in-memory result of an export.
type Files struct {
	Things, Properties, Edges, Comments, Changes, Facets []byte
	Meta                                                 []byte
}

func (f *Files) byName(table string) *[]byte {
	switch table {
	case "things":
		return &f.Things
	case "properties":
		return &f.Properties
	case "edges":
		return &f.Edges
	case "comments":
		return &f.Comments
	case "changes":
		return &f.Changes
	case "facets":
		return &f.Facets
	}
	return nil
}

// columnInfo is the slice of PRAGMA table_info the codec needs.
type columnInfo struct {
	name    string
	notNull bool
	pk      int // 0 = not part of the PK; otherwise 1-based position
}

// tableColumns reads a table's columns in declared (schema) order.
func tableColumns(conn *sqlite.Conn, table string) ([]columnInfo, error) {
	var cols []columnInfo
	err := sqlitex.ExecuteTransient(conn, fmt.Sprintf("PRAGMA table_info(%q)", table), &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			cols = append(cols, columnInfo{
				name:    stmt.ColumnText(1),
				notNull: stmt.ColumnInt64(3) != 0,
				pk:      int(stmt.ColumnInt64(5)),
			})
			return nil
		},
	})
	if err != nil {
		return nil, fmt.Errorf("table_info(%s): %w", table, err)
	}
	return cols, nil
}

// pkColumns returns the primary-key column names in key order.
func pkColumns(cols []columnInfo) []string {
	var pk []columnInfo
	for _, c := range cols {
		if c.pk > 0 {
			pk = append(pk, c)
		}
	}
	// Sort by pk position (small fixed sets; insertion sort keeps it dependency-free).
	for i := 1; i < len(pk); i++ {
		for j := i; j > 0 && pk[j-1].pk > pk[j].pk; j-- {
			pk[j-1], pk[j] = pk[j], pk[j-1]
		}
	}
	names := make([]string, len(pk))
	for i, c := range pk {
		names[i] = c.name
	}
	return names
}

// Export reads the DB and produces the wire files, stamping meta.json with the
// DB's schema version. actorID and exportedAt are kept out of the wire on
// purpose (see Meta).
func Export(ctx context.Context, database *db.DB, actorID, exportedAt string) (*Files, error) {
	conn, err := database.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer database.Put(conn)

	var f Files
	for _, spec := range syncedTables {
		data, err := exportTable(conn, spec.name)
		if err != nil {
			return nil, fmt.Errorf("export %s: %w", spec.name, err)
		}
		*f.byName(spec.name) = data
	}

	version, err := db.SchemaVersion(conn)
	if err != nil {
		return nil, err
	}
	_ = exportedAt
	_ = actorID
	mb, err := json.MarshalIndent(Meta{SchemaVersion: version}, "", "  ")
	if err != nil {
		return nil, err
	}
	f.Meta = append(mb, '\n')
	return &f, nil
}

// exportTable dumps one table as deterministic NDJSON: columns in schema order,
// rows sorted by primary key, per-column treatments applied.
func exportTable(conn *sqlite.Conn, table string) ([]byte, error) {
	cols, err := tableColumns(conn, table)
	if err != nil {
		return nil, err
	}
	names := make([]string, len(cols))
	for i, c := range cols {
		names[i] = quoteIdent(c.name)
	}
	q := "SELECT " + strings.Join(names, ", ") + " FROM " + quoteIdent(table)
	if pk := pkColumns(cols); len(pk) > 0 {
		quoted := make([]string, len(pk))
		for i, n := range pk {
			quoted[i] = quoteIdent(n)
		}
		q += " ORDER BY " + strings.Join(quoted, ", ")
	}

	var buf bytes.Buffer
	err = sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			encodeRow(&buf, table, cols, stmt)
			buf.WriteByte('\n')
			return nil
		},
	})
	if err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// encodeRow writes one row as a JSON object with columns in schema order,
// applying the declared per-column treatments. Hand-rolled to control key order
// and raw-JSON passthrough, which encoding/json maps cannot.
func encodeRow(buf *bytes.Buffer, table string, cols []columnInfo, stmt *sqlite.Stmt) {
	buf.WriteByte('{')
	first := true
	emit := func(name string, frag []byte) {
		if !first {
			buf.WriteByte(',')
		}
		first = false
		kb, _ := json.Marshal(name)
		buf.Write(kb)
		buf.WriteByte(':')
		buf.Write(frag)
	}
	for i, c := range cols {
		key := table + "." + c.name
		switch {
		case rawJSONCols[key]:
			emit(c.name, []byte(stmt.ColumnText(i)))
		case boolCols[key]:
			if stmt.ColumnInt64(i) != 0 {
				emit(c.name, []byte("true"))
			} else {
				emit(c.name, []byte("false"))
			}
		case omitEmptyCols[key]:
			if s := stmt.ColumnText(i); s != "" {
				emit(c.name, jsonString(s))
			}
		case timestampCols[c.name]:
			if stmt.ColumnType(i) != sqlite.TypeNull {
				emit(c.name, jsonString(db.FormatMS(stmt.ColumnInt64(i))))
			}
		default:
			if stmt.ColumnType(i) != sqlite.TypeNull {
				emit(c.name, jsonString(stmt.ColumnText(i)))
			}
		}
	}
	buf.WriteByte('}')
}

func jsonString(s string) []byte {
	b, _ := json.Marshal(s)
	return b
}

// quoteIdent wraps a SQL identifier in double quotes. The codec only ever quotes
// schema-derived table/column names, never user input.
func quoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

// Import reads the wire files and inserts their rows into the given DB. The
// caller opens (and migrates) the DB; Import does not truncate — it inserts on
// top of whatever's there, resolving collisions per each table's conflict
// policy. Used to load a fresh Snapshot for the merge step.
func Import(ctx context.Context, database *db.DB, files *Files) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	return db.WithTx(conn, func() error {
		for _, spec := range syncedTables {
			if err := importTable(conn, *files.byName(spec.name), spec); err != nil {
				return fmt.Errorf("import %s: %w", spec.name, err)
			}
		}
		return nil
	})
}

// importTable inserts each NDJSON line into the named table, mapping present JSON
// keys onto same-named columns and reversing each column's wire treatment.
func importTable(conn *sqlite.Conn, raw []byte, spec tableSpec) error {
	cols, err := tableColumns(conn, spec.name)
	if err != nil {
		return err
	}
	pk := pkColumns(cols)

	r := bufio.NewReader(bytes.NewReader(raw))
	lineNo := 0
	for {
		line, rerr := r.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			lineNo++
			var row map[string]json.RawMessage
			if err := json.Unmarshal(bytes.TrimSpace(line), &row); err != nil {
				return fmt.Errorf("line %d: %w", lineNo, err)
			}
			if spec.name == "changes" {
				pruneChangeSubject(row)
			}
			if err := applyRow(conn, spec, cols, pk, row); err != nil {
				return fmt.Errorf("line %d: %w", lineNo, err)
			}
		}
		if rerr == io.EOF {
			return nil
		}
		if rerr != nil {
			return rerr
		}
	}
}

// pruneChangeSubject drops the subject columns that don't belong to the row's
// subject_kind, preserving the changes-table CHECK invariant (a thing-change
// carries thing_id and NULL edge_*; an edge-change the reverse). Our own export
// already omits them, so this only hardens against a malformed wire row.
func pruneChangeSubject(row map[string]json.RawMessage) {
	var kind string
	if raw, ok := row["subject_kind"]; ok {
		_ = json.Unmarshal(raw, &kind)
	}
	switch kind {
	case "thing":
		delete(row, "edge_source_id")
		delete(row, "edge_target_id")
		delete(row, "edge_type")
	case "edge":
		delete(row, "thing_id")
	}
}

// insertRow builds and executes the INSERT for one wire row, binding only the
// columns present in the row and applying each column's reverse treatment.
func applyRow(conn *sqlite.Conn, spec tableSpec, cols []columnInfo, pk []string, row map[string]json.RawMessage) error {
	var names []string
	var values []any
	for _, c := range cols {
		raw, ok := row[c.name]
		if !ok {
			continue // absent → column default / NULL
		}
		val, skip, err := decodeValue(spec.name, c, raw)
		if err != nil {
			return fmt.Errorf("%s: %w", c.name, err)
		}
		if skip {
			continue
		}
		names = append(names, c.name)
		values = append(values, val)
	}

	var b strings.Builder
	b.WriteString("INSERT INTO ")
	b.WriteString(quoteIdent(spec.name))
	b.WriteString(" (")
	for i, n := range names {
		if i > 0 {
			b.WriteString(", ")
		}
		b.WriteString(quoteIdent(n))
	}
	b.WriteString(") VALUES (")
	for i := range names {
		if i > 0 {
			b.WriteString(", ")
		}
		b.WriteByte('?')
	}
	b.WriteByte(')')

	switch spec.conflict {
	case conflictIgnore:
		b.WriteString(" ON CONFLICT(")
		b.WriteString(joinIdents(pk))
		b.WriteString(") DO NOTHING")
	case conflictUpdate:
		b.WriteString(" ON CONFLICT(")
		b.WriteString(joinIdents(pk))
		b.WriteString(") DO UPDATE SET ")
		sets := updateAssignments(names, pk)
		b.WriteString(sets)
	}

	return db.Exec(conn, b.String(), values...)
}

// decodeValue reverses a column's wire treatment, returning the bound value and
// whether the column should be skipped (omitted from the INSERT → NULL/default).
func decodeValue(table string, c columnInfo, raw json.RawMessage) (any, bool, error) {
	key := table + "." + c.name
	switch {
	case rawJSONCols[key]:
		return string(raw), false, nil
	case boolCols[key]:
		var v bool
		if err := json.Unmarshal(raw, &v); err != nil {
			return nil, false, err
		}
		if v {
			return int64(1), false, nil
		}
		return int64(0), false, nil
	case timestampCols[c.name]:
		if string(raw) == "null" {
			return nil, true, nil
		}
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return nil, false, err
		}
		ms, err := db.ParseMS(s)
		if err != nil {
			return nil, false, err
		}
		// A nullable timestamp (deleted_at) reads back as NULL when zero; a NOT
		// NULL one (created_at/updated_at) stores the zero.
		if ms == 0 && !c.notNull {
			return nil, true, nil
		}
		return ms, false, nil
	default:
		if string(raw) == "null" {
			return nil, true, nil
		}
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return nil, false, err
		}
		return s, false, nil
	}
}

func joinIdents(names []string) string {
	quoted := make([]string, len(names))
	for i, n := range names {
		quoted[i] = quoteIdent(n)
	}
	return strings.Join(quoted, ", ")
}

// updateAssignments builds the `col = excluded.col` list for ON CONFLICT DO
// UPDATE, skipping the primary-key columns (the conflict target).
func updateAssignments(names, pk []string) string {
	isPK := make(map[string]bool, len(pk))
	for _, n := range pk {
		isPK[n] = true
	}
	var sets []string
	for _, n := range names {
		if isPK[n] {
			continue
		}
		sets = append(sets, quoteIdent(n)+" = excluded."+quoteIdent(n))
	}
	return strings.Join(sets, ", ")
}

// WriteFiles writes the seven wire files into dir.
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
