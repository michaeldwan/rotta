// Package git is the v1 sync engine: git transport with JSON Lines wire format.
//
// The codec converts between a SQLite DB and eight canonical files:
//
//	things.jsonl      properties.jsonl      edges.jsonl
//	comments.jsonl    facets.jsonl          goals.jsonl
//	stamps.jsonl      meta.json
//
// The codec is GENERIC: column order and names come from the live schema
// (PRAGMA table_info), not hand-maintained lists. Only the handful of columns
// that need special wire handling are declared (timestamps, raw-JSON columns,
// the one bool, the omit-when-empty columns). Adding a column to a synced table
// requires no codec change — it rides the wire automatically.
//
// All JSON Lines rows are byte-deterministic: columns in schema order, rows sorted
// by primary key, ISO8601 ms timestamps, NULL/absent keys omitted, no internal
// whitespace, final newline. Two machines holding the same logical state produce
// byte-identical output — the round-trip and determinism tests in codec_test.go
// lock that in.
//
// facets.jsonl carries spine-key declarations and merges LWW on key, same rule
// as properties/edges; on import the wire row supersedes the init seed (ON
// CONFLICT DO UPDATE). comments.jsonl carries the standalone comments table and
// merges LWW on id with a deleted_at tombstone — same rule as properties, keyed
// by id.
//
// The wire schema version is the DB's PRAGMA user_version (see
// db.DatabaseSchemaVersion). That value is the explicit migration filename
// version, not the number of embedded migration files. Export stamps it into
// meta.json after checking it is supported by this binary; Pull compares the
// remote value to db.TargetSchemaVersion and the embedded supported versions
// (see Engine.Pull).
package git

import (
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"

	"github.com/michaeldwan/things/internal/db"
)

// Meta is what goes into meta.json. SchemaVersion is the exporting DB's
// PRAGMA user_version: an exact migration filename version. Pull accepts exact
// older embedded versions by forward-migrating them, refuses newer versions, and
// refuses versions this binary does not embed.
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
//
// comments.scope is a stopgap: a pre-015 (v14) snapshot's comments table still
// has a scope column holding a JSON array, so a v14 import must read it verbatim;
// forward-migration 015 then drops the column. At the current schema the entry is
// inert — post-015 comments has no scope column, so PRAGMA never lists it and
// neither encode nor decode ever keys on it. The real fix is the per-version row
// structs in 90bcz35x7aw8zm86, which delete this treatment-map dispatch entirely.
var rawJSONCols = map[string]bool{
	"properties.value": true,
	"things.scopes":    true,
	"comments.scope":   true,
}

// boolCols are INTEGER 0/1 stored, true/false on the wire. Keyed "table.column".
var boolCols = map[string]bool{
	"facets.multi_value": true,
}

// intCols are INTEGER columns emitted as bare JSON numbers (not quoted strings,
// the default-path treatment) and imported back as int64. Keyed "table.column".
var intCols = map[string]bool{
	"things.priority":    true,
	"goals.position":     true,
	"stamps.write_order": true,
}

// blobCols are BLOB columns emitted as lowercase-hex strings and imported back as
// []byte. Keyed "table.column". The goal/stamp content digests are the staleness
// keys (migration 025); hex keeps them ASCII-safe on the wire and byte-exact on
// round-trip.
var blobCols = map[string]bool{
	"goals.content_digest": true,
	"stamps.bound_digest":  true,
}

// omitEmptyCols are NOT NULL TEXT columns (DEFAULT ”) omitted from the wire
// when empty, keeping common rows compact. Keyed "table.column". The per-write
// identity columns default to ” (host/session unknown on legacy or human-shaped
// rows), so omitting them keeps the common row small without losing information —
// an absent column re-defaults to ” on import.
var omitEmptyCols = map[string]bool{
	"things.created_host":    true,
	"things.updated_host":    true,
	"things.created_session": true,
	"things.updated_session": true,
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
	// conflictUpdate lets the wire row supersede an existing one — used for
	// facets, whose rows the init pre-seeds.
	conflictUpdate
)

// tableSpec names a synced table and its import conflict resolution. Everything
// else (columns, order, primary key) is read from the live schema.
type tableSpec struct {
	name     string
	conflict conflictPolicy
	since    int
}

// syncedTables is the wire order. Each table's columns and PK come from PRAGMA
// table_info at runtime.
var syncedTables = []tableSpec{
	{"things", conflictReplace, 1},
	{"properties", conflictReplace, 1},
	{"edges", conflictReplace, 1},
	{"comments", conflictReplace, 7},
	{"facets", conflictUpdate, 3},
	{"goals", conflictReplace, 18},
	{"stamps", conflictReplace, 19},
}

// Files is the in-memory result of an export.
type Files struct {
	Things, Properties, Edges, Comments, Facets, Goals, Stamps []byte
	Meta                                                       []byte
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
	case "facets":
		return &f.Facets
	case "goals":
		return &f.Goals
	case "stamps":
		return &f.Stamps
	}
	return nil
}

// Column introspection (ColumnInfo, TableColumns, PKColumns) and the SQL
// identifier helpers (QuoteIdent, JoinIdents, UpdateAssignments) live in
// internal/db so the merge upserts there can share the one home — see
// internal/db/introspect.go. The codec aliases them locally to keep its call
// sites short.

type columnInfo = db.ColumnInfo

var (
	tableColumns      = db.TableColumns
	pkColumns         = db.PKColumns
	quoteIdent        = db.QuoteIdent
	joinIdents        = db.JoinIdents
	updateAssignments = db.UpdateAssignments
)

// ExportOptions narrows what Export emits. A nil *ExportOptions (or one with no
// Scopes) is the unfiltered default — every row of every synced table. With
// Scopes set, the export is restricted to things whose scopes column contains
// any of the values, plus their owned rows; see Export for the exact rule.
type ExportOptions struct {
	// Scopes is an OR list of typed scope identifiers (e.g.
	// "git:github.com/team/project"). A thing is included when its scopes
	// column contains any of them.
	Scopes []string
}

// filteredWhere is the per-table WHERE clause for a filtered export, joining
// each table against the matched_things temp table Export builds from the scope
// filter. facets has no entry: it is dropped entirely from a filtered export.
var filteredWhere = map[string]string{
	"things":     `WHERE "id" IN (SELECT id FROM matched_things)`,
	"properties": `WHERE "thing_id" IN (SELECT id FROM matched_things)`,
	"comments":   `WHERE "thing_id" IN (SELECT id FROM matched_things)`,
	"edges":      `WHERE "source_id" IN (SELECT id FROM matched_things) AND "target_id" IN (SELECT id FROM matched_things)`,
	"goals":      `WHERE "thing_id" IN (SELECT id FROM matched_things)`,
	"stamps":     `WHERE "goal_id" IN (SELECT id FROM goals WHERE "thing_id" IN (SELECT id FROM matched_things))`,
}

// Export reads the DB and produces the wire files, stamping meta.json with
// db.DatabaseSchemaVersion. Export refuses a local DB whose user_version is newer
// than db.TargetSchemaVersion, older than db.EarliestSchemaVersion, or not
// accepted by db.SupportedSchemaVersion, preventing this binary from publishing
// a schema it cannot later read. Actor and export-time are deliberately kept out
// of the wire (see Meta), so Export takes neither.
//
// With opts.Scopes set the export is filtered: things whose scopes column
// contains any of the values, their properties and comments (by thing_id), and
// edges whose source and target are both in the matched set. Floating comments
// (thing_id with no matching thing) and facets are excluded, and the matched set
// is drawn from the full things table including tombstones — tombstones must
// sync for the merge to converge. A nil or empty-Scopes opts exports everything.
func Export(ctx context.Context, database *db.DB, opts *ExportOptions) (*Files, error) {
	conn, err := database.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer database.Put(conn)

	version, err := db.DatabaseSchemaVersion(conn)
	if err != nil {
		return nil, err
	}
	if target := db.TargetSchemaVersion(); version > target {
		return nil, fmt.Errorf("export: database schema version %d is newer than target schema version %d", version, target)
	}
	if earliest := db.EarliestSchemaVersion(); version < earliest {
		return nil, fmt.Errorf("export: database schema version %d is older than earliest supported schema version %d", version, earliest)
	}
	if !db.SupportedSchemaVersion(version) {
		return nil, fmt.Errorf("export: database schema version %d is not supported by embedded migrations", version)
	}

	filtered := opts != nil && len(opts.Scopes) > 0
	if filtered {
		if err := createMatchedThings(conn, opts.Scopes); err != nil {
			return nil, fmt.Errorf("export: match scopes: %w", err)
		}
		defer func() { _ = db.Exec(conn, "DROP TABLE IF EXISTS matched_things") }()
	}

	var f Files
	for _, spec := range syncedTables {
		if version < spec.since {
			continue
		}
		where := ""
		if filtered {
			if spec.name == "facets" {
				continue // facets are excluded from filtered exports
			}
			w, ok := filteredWhere[spec.name]
			if !ok {
				// A synced table with no filter rule would export in full to a
				// scope-filtered remote — a silent scope leak. Fail loudly so a
				// newly added table to syncedTables can't slip through unscoped.
				return nil, fmt.Errorf("export: synced table %q has no filtered-export rule; refusing to export it unfiltered to a scoped remote", spec.name)
			}
			where = w
		}
		data, err := exportTable(conn, spec.name, where)
		if err != nil {
			return nil, fmt.Errorf("export %s: %w", spec.name, err)
		}
		*f.byName(spec.name) = data
	}

	mb, err := json.MarshalIndent(Meta{SchemaVersion: version}, "", "  ")
	if err != nil {
		return nil, err
	}
	f.Meta = append(mb, '\n')
	return &f, nil
}

// createMatchedThings builds the matched_things temp table holding the ids of
// things whose scopes column matches any of the filter patterns. json_each
// unrolls the scopes JSON array so a thing matches when any element matches. Each
// filter is tested with things_scope_match(pattern, value) — segment-bounded
// `*`/`?` are the only wildcards, so a filter with neither is an exact match. The
// filters are OR'd: one placeholder-bound call per pattern. Drawn from
// the full things table, so tombstoned rows that match a scope are included —
// they must sync for the merge to converge.
func createMatchedThings(conn *sqlite.Conn, scopes []string) error {
	matches := make([]string, len(scopes))
	args := make([]any, len(scopes))
	for i, s := range scopes {
		matches[i] = "things_scope_match(?, value)"
		args[i] = s
	}
	q := `CREATE TEMP TABLE matched_things AS
		SELECT id FROM things WHERE EXISTS (
			SELECT 1 FROM json_each(things.scopes)
			WHERE ` + strings.Join(matches, " OR ") + `)`
	return db.Exec(conn, q, args...)
}

// exportTable dumps one table as deterministic JSON Lines: columns in schema order,
// rows sorted by primary key, per-column treatments applied. An optional where
// clause (already prefixed with "WHERE") narrows a filtered export.
func exportTable(conn *sqlite.Conn, table, where string) ([]byte, error) {
	cols, err := tableColumns(conn, table)
	if err != nil {
		return nil, err
	}
	names := make([]string, len(cols))
	for i, c := range cols {
		names[i] = quoteIdent(c.Name)
	}
	q := "SELECT " + strings.Join(names, ", ") + " FROM " + quoteIdent(table)
	if where != "" {
		q += " " + where
	}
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
		key := table + "." + c.Name
		switch {
		case rawJSONCols[key]:
			emit(c.Name, []byte(stmt.ColumnText(i)))
		case boolCols[key]:
			if stmt.ColumnInt64(i) != 0 {
				emit(c.Name, []byte("true"))
			} else {
				emit(c.Name, []byte("false"))
			}
		case intCols[key]:
			if stmt.ColumnType(i) != sqlite.TypeNull {
				emit(c.Name, []byte(strconv.FormatInt(stmt.ColumnInt64(i), 10)))
			}
		case blobCols[key]:
			if stmt.ColumnType(i) != sqlite.TypeNull {
				blob := make([]byte, stmt.ColumnLen(i))
				stmt.ColumnBytes(i, blob)
				emit(c.Name, jsonString(hex.EncodeToString(blob)))
			}
		case omitEmptyCols[key]:
			if s := stmt.ColumnText(i); s != "" {
				emit(c.Name, jsonString(s))
			}
		case timestampCols[c.Name]:
			if stmt.ColumnType(i) != sqlite.TypeNull {
				emit(c.Name, jsonString(db.FormatMS(stmt.ColumnInt64(i))))
			}
		default:
			if stmt.ColumnType(i) != sqlite.TypeNull {
				emit(c.Name, jsonString(stmt.ColumnText(i)))
			}
		}
	}
	buf.WriteByte('}')
}

func jsonString(s string) []byte {
	b, _ := json.Marshal(s)
	return b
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

	version, err := db.DatabaseSchemaVersion(conn)
	if err != nil {
		return err
	}
	return db.WithTx(conn, func() error {
		for _, spec := range syncedTables {
			if version < spec.since {
				continue
			}
			if err := importTable(conn, *files.byName(spec.name), spec); err != nil {
				return fmt.Errorf("import %s: %w", spec.name, err)
			}
		}
		return nil
	})
}

// importTable inserts each JSON Lines line into the named table, mapping present JSON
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

// insertRow builds and executes the INSERT for one wire row, binding only the
// columns present in the row and applying each column's reverse treatment.
func applyRow(conn *sqlite.Conn, spec tableSpec, cols []columnInfo, pk []string, row map[string]json.RawMessage) error {
	var names []string
	var values []any
	for _, c := range cols {
		raw, ok := row[c.Name]
		if !ok {
			continue // absent → column default / NULL
		}
		val, skip, err := decodeValue(spec.name, c, raw)
		if err != nil {
			return fmt.Errorf("%s: %w", c.Name, err)
		}
		if skip {
			continue
		}
		names = append(names, c.Name)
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

	if spec.conflict == conflictUpdate {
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
	key := table + "." + c.Name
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
	case intCols[key]:
		if string(raw) == "null" {
			return nil, true, nil
		}
		var v int64
		if err := json.Unmarshal(raw, &v); err != nil {
			return nil, false, err
		}
		return v, false, nil
	case blobCols[key]:
		if string(raw) == "null" {
			return nil, true, nil
		}
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return nil, false, err
		}
		b, err := hex.DecodeString(s)
		if err != nil {
			return nil, false, err
		}
		return b, false, nil
	case timestampCols[c.Name]:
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
		if ms == 0 && !c.NotNull {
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

// WriteFiles writes the eight wire files into dir.
func (f *Files) WriteFiles(dir string) error {
	for _, e := range []struct {
		name string
		data []byte
	}{
		{"things.jsonl", f.Things},
		{"properties.jsonl", f.Properties},
		{"edges.jsonl", f.Edges},
		{"comments.jsonl", f.Comments},
		{"facets.jsonl", f.Facets},
		{"goals.jsonl", f.Goals},
		{"stamps.jsonl", f.Stamps},
		{"meta.json", f.Meta},
	} {
		if err := os.WriteFile(dir+"/"+e.name, e.data, 0o644); err != nil {
			return err
		}
	}
	return nil
}
