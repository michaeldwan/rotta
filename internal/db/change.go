package db

import (
	"encoding/json"
	"fmt"
	"time"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
	"github.com/michaeldwan/things/internal/provenance"
)

// SubjectKind values.
const (
	SubjectKindThing = "thing"
	SubjectKindEdge  = "edge"
)

// Change Op values.
const (
	ChangeOpCreate = "create"
	ChangeOpUpdate = "update"
	ChangeOpLink   = "link"
	ChangeOpUnlink = "unlink"
)

// Change is one row in the audit trail. Append-only.
//
// Ordering is by (CreatedAt, ID). CreatedAt is epoch-ms — two changes inside
// the same millisecond tie on the timestamp; the ULID secondary sort gives
// a deterministic order because internal/id is monotonic within a process.
type Change struct {
	ID           string          `json:"id"`
	SubjectKind  string          `json:"subject_kind"`
	ThingID      string          `json:"thing_id,omitempty"`
	EdgeSourceID string          `json:"edge_source_id,omitempty"`
	EdgeTargetID string          `json:"edge_target_id,omitempty"`
	EdgeType     string          `json:"edge_type,omitempty"`
	Actor        string          `json:"actor,omitempty"`
	Session      string          `json:"session,omitempty"`
	Op           string          `json:"op"`
	Diff         json.RawMessage `json:"diff,omitempty"`
	Message      string          `json:"message,omitempty"`
	Context      json.RawMessage `json:"context,omitempty"`
	CreatedAt    string          `json:"created_at"`
}

const changeColumns = "id, subject_kind, thing_id, edge_source_id, edge_target_id, edge_type, actor, session, op, diff, message, context, created_at"

func scanChange(stmt *sqlite.Stmt) Change {
	return Change{
		ID:           stmt.ColumnText(0),
		SubjectKind:  stmt.ColumnText(1),
		ThingID:      stmt.ColumnText(2),
		EdgeSourceID: stmt.ColumnText(3),
		EdgeTargetID: stmt.ColumnText(4),
		EdgeType:     stmt.ColumnText(5),
		Actor:        stmt.ColumnText(6),
		Session:      stmt.ColumnText(7),
		Op:           stmt.ColumnText(8),
		Diff:         json.RawMessage(stmt.ColumnText(9)),
		Message:      stmt.ColumnText(10),
		Context:      json.RawMessage(stmt.ColumnText(11)),
		CreatedAt:    FormatMS(stmt.ColumnInt64(12)),
	}
}

var validChangeOps = map[string]bool{
	ChangeOpCreate: true,
	ChangeOpUpdate: true,
	ChangeOpLink:   true,
	ChangeOpUnlink: true,
}

// AppendChange inserts a change row inside the caller's transaction.
//
// ID, Actor, and CreatedAt are auto-filled when zero. Diff and Context default
// to "{}" and are validated as JSON.
func AppendChange(conn *sqlite.Conn, c Change) error {
	switch c.SubjectKind {
	case SubjectKindThing:
		if c.ThingID == "" {
			return &ValidationError{Field: "thing_id", Message: "required when subject_kind=thing"}
		}
		if c.EdgeSourceID != "" || c.EdgeTargetID != "" || c.EdgeType != "" {
			return &ValidationError{Field: "edge", Message: "edge fields must be empty when subject_kind=thing"}
		}
	case SubjectKindEdge:
		if c.EdgeSourceID == "" || c.EdgeTargetID == "" || c.EdgeType == "" {
			return &ValidationError{Field: "edge", Message: "edge_source_id, edge_target_id, edge_type all required when subject_kind=edge"}
		}
		if c.ThingID != "" {
			return &ValidationError{Field: "thing_id", Message: "must be empty when subject_kind=edge"}
		}
	default:
		return &ValidationError{Field: "subject_kind", Message: fmt.Sprintf("invalid value %q (must be thing or edge)", c.SubjectKind)}
	}
	if !validChangeOps[c.Op] {
		return &ValidationError{Field: "op", Message: fmt.Sprintf("invalid value %q (must be create, update, link, or unlink)", c.Op)}
	}

	diff, err := defaultJSONObject("diff", c.Diff)
	if err != nil {
		return err
	}
	ctx, err := defaultJSONObject("context", c.Context)
	if err != nil {
		return err
	}

	if c.ID == "" {
		c.ID = id.New()
	}
	if c.Actor == "" {
		c.Actor = provenance.CurrentActor()
	}
	// Session is process-uniform like Context, so it's resolved here rather than
	// threaded through every call site. Empty is a valid value (no signal in the
	// environment); CurrentSession returns "" in that case and the column keeps
	// its default.
	if c.Session == "" {
		c.Session = provenance.CurrentSession()
	}
	var createdMs int64
	if c.CreatedAt == "" {
		createdMs = time.Now().UnixMilli()
	} else {
		createdMs, err = ParseMS(c.CreatedAt)
		if err != nil {
			return &ValidationError{Field: "created_at", Message: fmt.Sprintf("invalid timestamp %q", c.CreatedAt)}
		}
	}

	// Honor the table's CHECK constraint: exactly one subject's columns are
	// non-NULL. nil any binds NULL.
	var thingArg, srcArg, tgtArg, typeArg any
	if c.SubjectKind == SubjectKindThing {
		thingArg = c.ThingID
	} else {
		srcArg = c.EdgeSourceID
		tgtArg = c.EdgeTargetID
		typeArg = c.EdgeType
	}

	return Exec(conn,
		"INSERT INTO changes ("+changeColumns+") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		c.ID, c.SubjectKind, thingArg, srcArg, tgtArg, typeArg,
		c.Actor, c.Session, c.Op, string(diff), c.Message, string(ctx), createdMs,
	)
}

func defaultJSONObject(field string, v json.RawMessage) (json.RawMessage, error) {
	if len(v) == 0 {
		return json.RawMessage("{}"), nil
	}
	if !json.Valid(v) {
		return nil, &ValidationError{Field: field, Message: "invalid JSON"}
	}
	return v, nil
}

// GetChangesForThing returns changes whose subject is thingID, in
// (created_at, id) order. Returns nil when there are none.
func GetChangesForThing(conn *sqlite.Conn, thingID string) ([]Change, error) {
	return queryChanges(conn, "WHERE thing_id = ?", thingID)
}

// GetChangesForEdge returns changes for one specific (source, target, type)
// edge tuple, in (created_at, id) order.
func GetChangesForEdge(conn *sqlite.Conn, sourceID, targetID, edgeType string) ([]Change, error) {
	return queryChanges(conn, "WHERE edge_source_id = ? AND edge_target_id = ? AND edge_type = ?", sourceID, targetID, edgeType)
}

func queryChanges(conn *sqlite.Conn, where string, args ...any) ([]Change, error) {
	var out []Change
	err := Query(conn,
		"SELECT "+changeColumns+" FROM changes "+where+" ORDER BY created_at, id",
		func(stmt *sqlite.Stmt) error {
			out = append(out, scanChange(stmt))
			return nil
		},
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("query changes: %w", err)
	}
	return out, nil
}
