package db

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/provenance"
)

// Edge is a typed relationship between two things.
type Edge struct {
	SourceID  string `json:"source_id"`
	TargetID  string `json:"target_id"`
	Type      string `json:"type"`
	Reason    string `json:"reason,omitempty"`
	CreatedAt string `json:"created_at"`
	CreatedBy string `json:"created_by,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
	UpdatedBy string `json:"updated_by,omitempty"`
}

const edgeColumns = "source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by"

func scanEdge(stmt *sqlite.Stmt) Edge {
	return Edge{
		SourceID:  stmt.ColumnText(0),
		TargetID:  stmt.ColumnText(1),
		Type:      stmt.ColumnText(2),
		Reason:    stmt.ColumnText(3),
		CreatedAt: stmt.ColumnText(4),
		CreatedBy: stmt.ColumnText(5),
		UpdatedAt: FormatMS(stmt.ColumnInt64(6)),
		UpdatedBy: stmt.ColumnText(7),
	}
}

// CreateEdgeParams is the JSON shape accepted by `things link`.
type CreateEdgeParams struct {
	Type    string `json:"type"`
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
}

// DeleteEdgeParams is the JSON shape accepted by `things unlink`.
type DeleteEdgeParams struct {
	Type    string `json:"type"`
	Message string `json:"message,omitempty"`
}

// EdgeRef is a hydrated reference to the thing on the other end of an edge,
// plus the edge's own provenance timestamps.
type EdgeRef struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Status    string `json:"status"`
	UpdatedAt string `json:"updated_at,omitempty"`
	UpdatedBy string `json:"updated_by,omitempty"`
}

// EdgesByDirection groups a thing's edges by direction then type.
type EdgesByDirection struct {
	Outgoing map[string][]EdgeRef `json:"outgoing,omitempty"`
	Incoming map[string][]EdgeRef `json:"incoming,omitempty"`
}

// seqOrderBy orders things by their `seq` property ascending (missing seq
// sorts last) then created_at. Requires a `LEFT JOIN properties p` aliased
// as `p` with `p.key = 'seq'` and the things table aliased `t`.
const seqOrderBy = `
	ORDER BY
	  CASE WHEN p.value IS NULL THEN 1 ELSE 0 END,
	  CAST(p.value AS INTEGER),
	  t.created_at`

// Edge type enum. Declaration order is canonical (used in error messages).
//
// addresses is the motivation→plan relationship: source addresses target,
// e.g. a plan addresses an issue. The DB doesn't enforce type pairings on
// either end — review tooling is the right place for that.
//
// contributes_to is the grouping relationship: source contributes to target,
// e.g. a task contributes to a milestone/release. The container's
// effective_status rolls up from its contributors (see done_eligible in
// effective_status.go); closing the container never closes contributors. Like
// addresses, it's a direct backlink — not cycle-checked, since the rollup never
// walks transitively.
var validEdgeTypes = []string{"child_of", "contributes_to", "blocks", "duplicate_of", "supersedes", "relates_to", "addresses"}

var validEdgeTypesMsg = oxfordOr(validEdgeTypes)

// edgeInverseNames maps an edge type to its incoming-direction view name.
// Outgoing edges are surfaced under their type name; the incoming view on the
// target uses the inverse name when one is defined, else the type name.
// Other edge types (child_of, blocks, etc.) surface the type name in both
// directions today.
var edgeInverseNames = map[string]string{
	"addresses":      "addressed_by",
	"contributes_to": "contributors",
}

func incomingName(edgeType string) string {
	if name, ok := edgeInverseNames[edgeType]; ok {
		return name
	}
	return edgeType
}

// CreateEdge inserts an edge between two existing things.
// For child_of and blocks, rejects edges that would create a cycle, and
// (for child_of) auto-assigns a `seq` property on the source if absent.
func CreateEdge(conn *sqlite.Conn, sourceID, targetID string, p CreateEdgeParams) (Edge, error) {
	if !slices.Contains(validEdgeTypes, p.Type) {
		return Edge{}, &ValidationError{
			Field:   "type",
			Message: fmt.Sprintf("invalid value %q (must be %s)", p.Type, validEdgeTypesMsg),
		}
	}
	if sourceID == targetID {
		return Edge{}, &ValidationError{Field: "source_id,target_id", Message: "self-edge not allowed"}
	}

	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	edge := Edge{
		SourceID:  sourceID,
		TargetID:  targetID,
		Type:      p.Type,
		Reason:    p.Reason,
		CreatedAt: FormatMS(nowMs),
		CreatedBy: actor,
		UpdatedAt: FormatMS(nowMs),
		UpdatedBy: actor,
	}

	err := WithTx(conn, func() error {
		// child_of and blocks impose ordering; cycles break their semantics.
		if p.Type == "child_of" || p.Type == "blocks" {
			cycle, err := wouldCycle(conn, sourceID, targetID, p.Type)
			if err != nil {
				return err
			}
			if cycle {
				return &CycleError{EdgeType: p.Type, SourceID: sourceID, TargetID: targetID}
			}
		}

		// Resurrect a tombstoned row if present; a live conflict is a no-op
		// (changes()==0) and we report it as a duplicate.
		if err := Exec(conn,
			`INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
			 ON CONFLICT(source_id, target_id, type) DO UPDATE SET
			   reason = excluded.reason,
			   updated_at = excluded.updated_at,
			   updated_by = excluded.updated_by,
			   deleted_at = NULL,
			   deleted_by = NULL
			 WHERE edges.deleted_at IS NOT NULL`,
			edge.SourceID, edge.TargetID, edge.Type, edge.Reason, edge.CreatedAt, edge.CreatedBy, nowMs, edge.UpdatedBy,
		); err != nil {
			return err
		}
		if conn.Changes() == 0 {
			return &DuplicateEdgeError{SourceID: sourceID, TargetID: targetID, EdgeType: p.Type}
		}

		if p.Type == "child_of" {
			if err := assignSeqIfAbsent(conn, sourceID, targetID); err != nil {
				return err
			}
		}
		return AppendChange(conn, Change{
			SubjectKind:  SubjectKindEdge,
			EdgeSourceID: edge.SourceID,
			EdgeTargetID: edge.TargetID,
			EdgeType:     edge.Type,
			Actor:        actor,
			Op:           ChangeOpLink,
			Diff:         buildEdgeDiff(edge, "link"),
			Message:      p.Message,
			Context:      provenance.CurrentContext(),
		})
	})
	if err != nil {
		return Edge{}, fmt.Errorf("create edge: %w", err)
	}
	return edge, nil
}

// wouldCycle reports whether (source -> target) of given type would create
// a cycle: is `source` reachable from `target` via edges of the same type?
func wouldCycle(conn *sqlite.Conn, sourceID, targetID, edgeType string) (bool, error) {
	found := false
	err := QueryRow(conn, `
		WITH RECURSIVE reachable(id) AS (
		  SELECT target_id FROM edges WHERE source_id = ? AND type = ? AND deleted_at IS NULL
		  UNION
		  SELECT e.target_id FROM edges e JOIN reachable r ON e.source_id = r.id WHERE e.type = ? AND e.deleted_at IS NULL
		)
		SELECT 1 FROM reachable WHERE id = ? LIMIT 1`,
		func(stmt *sqlite.Stmt) error {
			found = true
			return nil
		},
		targetID, edgeType, edgeType, sourceID,
	)
	if err != nil {
		return false, err
	}
	return found, nil
}

// assignSeqIfAbsent assigns a `seq` property to sourceID if it doesn't have
// one. The new seq is max(seq among other children of parentID) + 1000, or
// 1000 if there are no other children.
func assignSeqIfAbsent(conn *sqlite.Conn, sourceID, parentID string) error {
	hasSeq := false
	err := QueryRow(conn,
		"SELECT 1 FROM properties WHERE thing_id = ? AND key = 'seq'",
		func(stmt *sqlite.Stmt) error { hasSeq = true; return nil },
		sourceID,
	)
	if err != nil {
		return err
	}
	if hasSeq {
		return nil
	}

	maxSeq := 0
	err = QueryRow(conn, `
		SELECT COALESCE(MAX(CAST(p.value AS INTEGER)), 0) FROM properties p
		JOIN edges e ON e.source_id = p.thing_id
		WHERE e.target_id = ? AND e.type = 'child_of' AND e.deleted_at IS NULL AND p.key = 'seq' AND p.thing_id != ?`,
		func(stmt *sqlite.Stmt) error { maxSeq = stmt.ColumnInt(0); return nil },
		parentID, sourceID,
	)
	if err != nil {
		return err
	}
	return SetProperty(conn, sourceID, "seq", json.RawMessage(strconv.Itoa(maxSeq+1000)))
}

// GetEdges returns all edges where thingID is source or target, grouped by
// direction then type. Returns nil if the thing has no edges.
func GetEdges(conn *sqlite.Conn, thingID string) (*EdgesByDirection, error) {
	things := []Thing{{ID: thingID}}
	if err := attachEdgesBulk(conn, things); err != nil {
		return nil, fmt.Errorf("get edges: %w", err)
	}
	return things[0].Edges, nil
}

// attachEdgesBulk loads edges for many things in a single query.
func attachEdgesBulk(conn *sqlite.Conn, things []Thing) error {
	if len(things) == 0 {
		return nil
	}
	byID := make(map[string]*Thing, len(things))
	placeholders := make([]string, len(things))
	args := make([]any, 0, 2*len(things))
	for i := range things {
		byID[things[i].ID] = &things[i]
		placeholders[i] = "?"
	}
	for i := range things {
		args = append(args, things[i].ID)
	}
	for i := range things {
		args = append(args, things[i].ID)
	}
	// Comments attach via relates_to and are surfaced through the dedicated
	// comments[]/inherited_context projection, never as work-relations — so an
	// edge with a comment on either end is excluded here. Without this, a
	// `things comment` note leaks into `edges.relates_to` as a blank-title ref
	// that reads like a real dependency.
	args = append(args, ThingTypeComment, ThingTypeComment)
	ph := strings.Join(placeholders, ", ")
	q := `SELECT e.type, e.source_id, e.target_id,
	             src.title, src.status,
	             tgt.title, tgt.status,
	             e.updated_at, e.updated_by
	      FROM edges e
	      JOIN things src ON src.id = e.source_id
	      JOIN things tgt ON tgt.id = e.target_id
	      WHERE (e.source_id IN (` + ph + `) OR e.target_id IN (` + ph + `)) AND e.deleted_at IS NULL
	            AND src.type != ? AND tgt.type != ?
	      ORDER BY e.type, e.created_at`
	return Query(conn, q, func(stmt *sqlite.Stmt) error {
		etype := stmt.ColumnText(0)
		srcID := stmt.ColumnText(1)
		tgtID := stmt.ColumnText(2)
		srcTitle := stmt.ColumnText(3)
		srcStatus := stmt.ColumnText(4)
		tgtTitle := stmt.ColumnText(5)
		tgtStatus := stmt.ColumnText(6)
		edgeUpdatedAt := FormatMS(stmt.ColumnInt64(7))
		edgeUpdatedBy := stmt.ColumnText(8)
		if t, ok := byID[srcID]; ok {
			if t.Edges == nil {
				t.Edges = &EdgesByDirection{}
			}
			if t.Edges.Outgoing == nil {
				t.Edges.Outgoing = map[string][]EdgeRef{}
			}
			t.Edges.Outgoing[etype] = append(t.Edges.Outgoing[etype], EdgeRef{ID: tgtID, Title: tgtTitle, Status: tgtStatus, UpdatedAt: edgeUpdatedAt, UpdatedBy: edgeUpdatedBy})
		}
		if t, ok := byID[tgtID]; ok {
			if t.Edges == nil {
				t.Edges = &EdgesByDirection{}
			}
			if t.Edges.Incoming == nil {
				t.Edges.Incoming = map[string][]EdgeRef{}
			}
			inName := incomingName(etype)
			t.Edges.Incoming[inName] = append(t.Edges.Incoming[inName], EdgeRef{ID: srcID, Title: srcTitle, Status: srcStatus, UpdatedAt: edgeUpdatedAt, UpdatedBy: edgeUpdatedBy})
		}
		return nil
	}, args...)
}

// GetChildren returns things with `child_of` edge → parentID, ordered by
// the `seq` property ascending (missing or non-numeric seq sorts last),
// then by created_at.
func GetChildren(conn *sqlite.Conn, parentID string) ([]Thing, error) {
	var things []Thing
	err := Query(conn, `
		SELECT `+thingColumnsT+`
		FROM things t
		JOIN edges e ON e.source_id = t.id
		LEFT JOIN properties p ON p.thing_id = t.id AND p.key = 'seq'
		WHERE e.target_id = ? AND e.type = 'child_of' AND e.deleted_at IS NULL`+seqOrderBy,
		func(stmt *sqlite.Stmt) error {
			things = append(things, scanThing(stmt))
			return nil
		}, parentID,
	)
	if err != nil {
		return nil, fmt.Errorf("get children: %w", err)
	}
	if err := attachPropertiesBulk(conn, things); err != nil {
		return nil, err
	}
	return things, nil
}

// DeleteEdge soft-deletes one edge by stamping deleted_at and returns the
// pre-deletion row. Returns EdgeNotFoundError if the edge does not exist or
// is already tombstoned. Writes an unlink change row in the same tx.
func DeleteEdge(conn *sqlite.Conn, sourceID, targetID, edgeType, message string) (Edge, error) {
	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	var edge Edge
	var found bool
	err := WithTx(conn, func() error {
		if err := QueryRow(conn,
			`UPDATE edges SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?
			 WHERE source_id = ? AND target_id = ? AND type = ? AND deleted_at IS NULL
			 RETURNING `+edgeColumns,
			func(stmt *sqlite.Stmt) error {
				edge = scanEdge(stmt)
				found = true
				return nil
			},
			nowMs, actor, nowMs, actor, sourceID, targetID, edgeType,
		); err != nil {
			return err
		}
		if !found {
			return &EdgeNotFoundError{SourceID: sourceID, TargetID: targetID, EdgeType: edgeType}
		}
		return AppendChange(conn, Change{
			SubjectKind:  SubjectKindEdge,
			EdgeSourceID: edge.SourceID,
			EdgeTargetID: edge.TargetID,
			EdgeType:     edge.Type,
			Actor:        actor,
			Op:           ChangeOpUnlink,
			Diff:         buildEdgeDiff(edge, "unlink"),
			Message:      message,
			Context:      provenance.CurrentContext(),
		})
	})
	if err != nil {
		return Edge{}, fmt.Errorf("delete edge: %w", err)
	}
	return edge, nil
}
