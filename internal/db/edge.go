package db

import (
	"fmt"
	"strings"
	"time"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/provenance"
)

// Edge is a typed relationship between two things.
type Edge struct {
	SourceID  string   `json:"source_id"`
	TargetID  string   `json:"target_id"`
	Type      EdgeType `json:"type"`
	CreatedAt string   `json:"created_at"`
	CreatedBy string   `json:"created_by,omitempty"`
	UpdatedAt string   `json:"updated_at,omitempty"`
	UpdatedBy string   `json:"updated_by,omitempty"`
}

const edgeColumns = "source_id, target_id, type, created_at, created_by, updated_at, updated_by"

func scanEdge(stmt *sqlite.Stmt) Edge {
	return Edge{
		SourceID:  stmt.ColumnText(0),
		TargetID:  stmt.ColumnText(1),
		Type:      EdgeType(stmt.ColumnText(2)),
		CreatedAt: FormatMS(stmt.ColumnInt64(3)),
		CreatedBy: stmt.ColumnText(4),
		UpdatedAt: FormatMS(stmt.ColumnInt64(5)),
		UpdatedBy: stmt.ColumnText(6),
	}
}

// CreateEdgeParams is the JSON shape accepted by `things link`.
type CreateEdgeParams struct {
	Type EdgeType `json:"type"`
}

// DeleteEdgeParams is the JSON shape accepted by `things unlink`.
type DeleteEdgeParams struct {
	Type EdgeType `json:"type"`
}

// EdgeRef is a hydrated reference to the thing on the other end of an edge,
// plus the edge's own provenance timestamps.
type EdgeRef struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Status    Status `json:"status"`
	UpdatedAt string `json:"updated_at,omitempty"`
	UpdatedBy string `json:"updated_by,omitempty"`
}

// EdgesByDirection groups a thing's edges by direction then type.
type EdgesByDirection struct {
	Outgoing map[string][]EdgeRef `json:"outgoing,omitempty"`
	Incoming map[string][]EdgeRef `json:"incoming,omitempty"`
}

// siblingOrderBy orders things priority-column descending (higher = more
// important), then created_at ascending, then id ascending. Requires the
// things table aliased `t`. ListRootThings, GetChildren, and GetSiblings all
// use it, so `tree` and the composed forest surface higher-priority things
// first with created_at preserving authoring order within a priority band. The
// trailing t.id makes the order total: created_at is wall-clock milliseconds
// (time.Now().UnixMilli), so two siblings created in the same ms would
// otherwise tie; the random id breaks that tie deterministically (its order is
// arbitrary but stable). ListReady orders by the same priority-then-created_at intent but
// inlines its own ORDER BY because it interposes primary_parent grouping
// between the two — keep the two in sync.
const siblingOrderBy = `
	ORDER BY
	  t.priority DESC,
	  t.created_at,
	  t.id`

// Edge type enum. Declaration order is canonical (used in error messages).
//
// addresses is the motivation→plan relationship: source addresses target,
// e.g. a plan addresses an issue. The DB doesn't enforce type pairings on
// either end — review tooling is the right place for that.
//
// contributes_to is the grouping relationship: source contributes to target,
// e.g. a task contributes to a milestone/release. It is a direct backlink —
// not cycle-checked — but does not drive any frontier derivation: the
// reviewable rollup (frontier.go) reads child_of, not contributes_to.
var validEdgeTypes = []EdgeType{EdgeTypeChildOf, EdgeTypeContributesTo, EdgeTypeBlocks, EdgeTypeDuplicateOf, EdgeTypeSupersedes, EdgeTypeRelatesTo, EdgeTypeAddresses}

// edgeInverseNames maps an edge type to its incoming-direction view name.
// Outgoing edges are surfaced under their type name; the incoming view on the
// target uses the inverse name when one is defined, else the type name.
// Other edge types (child_of, blocks, etc.) surface the type name in both
// directions today.
var edgeInverseNames = map[EdgeType]string{
	EdgeTypeAddresses:     "addressed_by",
	EdgeTypeContributesTo: "contributors",
}

func incomingName(edgeType EdgeType) string {
	if name, ok := edgeInverseNames[edgeType]; ok {
		return name
	}
	return string(edgeType)
}

// CreateEdge inserts an edge between two existing things, returning the edge and
// any evidence the addressed-evidence cascade auto-closed (empty for a
// non-addresses edge, or one whose source isn't yet done). For child_of and
// blocks, rejects edges that would create a cycle.
func CreateEdge(conn *sqlite.Conn, sourceID, targetID string, p CreateEdgeParams) (Edge, []CascadedResolution, error) {
	// Edge-type enum membership is schema-first now (internal/schema.Validate,
	// run by the applier before this is reached) — see
	// internal/schema/schema.go's package doc. Self-loop stays: it's a
	// cross-field (source vs target) equality check a static schema can't
	// express.
	if sourceID == targetID {
		return Edge{}, nil, &ValidationError{Field: "source_id,target_id", Message: "self-edge not allowed"}
	}

	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	edge := Edge{
		SourceID:  sourceID,
		TargetID:  targetID,
		Type:      p.Type,
		CreatedAt: FormatMS(nowMs),
		CreatedBy: actor,
		UpdatedAt: FormatMS(nowMs),
		UpdatedBy: actor,
	}

	var cascaded []CascadedResolution
	err := WithTx(conn, func() error {
		// child_of and blocks impose ordering; cycles break their semantics.
		if p.Type == EdgeTypeChildOf || p.Type == EdgeTypeBlocks {
			cycle, err := wouldCycle(conn, sourceID, targetID, p.Type)
			if err != nil {
				return err
			}
			if cycle {
				return &CycleError{EdgeType: string(p.Type), SourceID: sourceID, TargetID: targetID}
			}
		}

		// Resurrect a tombstoned row if present; a live conflict is a no-op
		// (changes()==0) and we report it as a duplicate.
		if err := Exec(conn,
			`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by)
			 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)
			 ON CONFLICT(source_id, target_id, type) DO UPDATE SET
			   updated_at = excluded.updated_at,
			   updated_by = excluded.updated_by,
			   deleted_at = NULL,
			   deleted_by = NULL
			 WHERE edges.deleted_at IS NOT NULL`,
			edge.SourceID, edge.TargetID, edge.Type, nowMs, edge.CreatedBy, nowMs, edge.UpdatedBy,
		); err != nil {
			return err
		}
		if conn.Changes() == 0 {
			return &DuplicateEdgeError{SourceID: sourceID, TargetID: targetID, EdgeType: string(p.Type)}
		}

		// Auto-materialize addressed evidence. Linking an `addresses` edge from an
		// already-done addresser can complete the target evidence's closure, so
		// recompute it in this same transaction — the counterpart to UpdateThing's
		// transition-to-done path. Only a done source can complete closure (an open
		// addresser keeps evidence un-addressed), so gate on it to skip the recompute
		// otherwise.
		if p.Type == EdgeTypeAddresses {
			var sourceDone bool
			if err := QueryRow(conn,
				"SELECT status FROM things_live WHERE id = ?",
				func(stmt *sqlite.Stmt) error {
					sourceDone = stmt.ColumnText(0) == string(StatusDone)
					return nil
				},
				sourceID,
			); err != nil {
				return err
			}
			if sourceDone {
				res, err := resolveAddressedEvidence(conn, targetID, sourceID, nowMs)
				if err != nil {
					return err
				}
				if res != nil {
					cascaded = append(cascaded, *res)
				}
			}
		}
		return nil
	})
	if err != nil {
		return Edge{}, nil, fmt.Errorf("create edge: %w", err)
	}
	return edge, cascaded, nil
}

// wouldCycle reports whether (source -> target) of given type would create
// a cycle: is `source` reachable from `target` via edges of the same type?
func wouldCycle(conn *sqlite.Conn, sourceID, targetID string, edgeType EdgeType) (bool, error) {
	found := false
	err := QueryRow(conn, `
		WITH RECURSIVE reachable(id) AS (
		  SELECT target_id FROM edges_live WHERE source_id = ? AND type = ?
		  UNION
		  SELECT e.target_id FROM edges_live e JOIN reachable r ON e.source_id = r.id WHERE e.type = ?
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
	// The query references the id list in two IN clauses (source_id, target_id),
	// so bind it twice.
	byID, placeholders, args := bulkKeys(things, 2)
	// A comment is no longer a things row, so no edge can carry one on either end
	// — the comments[]/inherited_context projection is the only comment surface,
	// and the old type-exclusion leak filter on endpoints is now structurally moot.
	ph := strings.Join(placeholders, ", ")
	q := `SELECT e.type, e.source_id, e.target_id,
	             src.title, src.status,
	             tgt.title, tgt.status,
	             e.updated_at, e.updated_by
	      FROM edges_live e
	      JOIN things_live src ON src.id = e.source_id
	      JOIN things_live tgt ON tgt.id = e.target_id
	      WHERE (e.source_id IN (` + ph + `) OR e.target_id IN (` + ph + `))
	      ORDER BY e.type, e.created_at`
	return Query(conn, q, func(stmt *sqlite.Stmt) error {
		etype := stmt.ColumnText(0)
		srcID := stmt.ColumnText(1)
		tgtID := stmt.ColumnText(2)
		srcTitle := stmt.ColumnText(3)
		srcStatus := Status(stmt.ColumnText(4))
		tgtTitle := stmt.ColumnText(5)
		tgtStatus := Status(stmt.ColumnText(6))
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
			inName := incomingName(EdgeType(etype))
			t.Edges.Incoming[inName] = append(t.Edges.Incoming[inName], EdgeRef{ID: srcID, Title: srcTitle, Status: srcStatus, UpdatedAt: edgeUpdatedAt, UpdatedBy: edgeUpdatedBy})
		}
		return nil
	}, args...)
}

// GetChildren returns things with `child_of` edge → parentID, ordered by the
// priority column descending (higher = more important), then by created_at.
// Properties, edges, goals, and the derived frontier are attached in bulk, so
// the forest walk reads each child's frontier without a per-node query.
func GetChildren(conn *sqlite.Conn, parentID string) ([]Thing, error) {
	var things []Thing
	err := Query(conn, `
		SELECT `+thingColumnsT+`
		FROM things_live t
		JOIN edges_live e ON e.source_id = t.id
		WHERE e.target_id = ? AND e.type = `+sqlEnum(EdgeTypeChildOf)+siblingOrderBy,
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
	if err := attachEdgesBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachGoalsBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachFrontierBulk(conn, things); err != nil {
		return nil, err
	}
	return things, nil
}

// DeleteEdge soft-deletes one edge by stamping deleted_at and returns the
// pre-deletion row. Returns EdgeNotFoundError if the edge does not exist or
// is already tombstoned.
func DeleteEdge(conn *sqlite.Conn, sourceID, targetID string, p DeleteEdgeParams) (Edge, error) {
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
			nowMs, actor, nowMs, actor, sourceID, targetID, p.Type,
		); err != nil {
			return err
		}
		if !found {
			return &EdgeNotFoundError{SourceID: sourceID, TargetID: targetID, EdgeType: string(p.Type)}
		}
		return nil
	})
	if err != nil {
		return Edge{}, fmt.Errorf("delete edge: %w", err)
	}
	return edge, nil
}
