package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// ListRootThings returns things with no `child_of` parent — the roots of the
// forest. Ordered by priority descending (critical > high > medium > low >
// unset), then by `seq` ascending (missing seq sorts last), then by created_at
// ascending. Properties and edges are attached.
func ListRootThings(conn *sqlite.Conn) ([]Thing, error) {
	q := `
		SELECT ` + thingColumns + `
		FROM things t
		LEFT JOIN properties pp ON pp.thing_id = t.id AND pp.key = 'priority'
		LEFT JOIN properties p  ON p.thing_id = t.id AND p.key = 'seq'
		WHERE NOT EXISTS (
		  SELECT 1 FROM edges e WHERE e.source_id = t.id AND e.type = 'child_of'
		)
		ORDER BY
		  CASE pp.value
		    WHEN '"critical"' THEN 0
		    WHEN '"high"'     THEN 1
		    WHEN '"medium"'   THEN 2
		    WHEN '"low"'      THEN 3
		    ELSE 4
		  END,
		  CASE WHEN p.value IS NULL THEN 1 ELSE 0 END,
		  CAST(p.value AS INTEGER),
		  t.created_at`

	var things []Thing
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		things = append(things, scanThing(stmt))
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("list root things: %w", err)
	}
	if err := attachPropertiesBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachEdgesBulk(conn, things); err != nil {
		return nil, err
	}
	return things, nil
}
