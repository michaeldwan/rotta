-- A live parent with a live direct blocks predecessor hands that blocker down
-- its whole child_of subtree, through terminal intermediates.
CREATE TEMP VIEW ancestor_blockers AS
WITH RECURSIVE inherited(thing_id, blocker_id) AS (
  SELECT ce.source_id, be.source_id
  FROM things_live p
  CROSS JOIN edges_live be ON be.target_id = p.id AND be.type = 'blocks'
  CROSS JOIN things_live b ON b.id = be.source_id AND b.status NOT IN ('done', 'canceled')
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
  UNION
  SELECT ce.source_id, i.blocker_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, blocker_id FROM inherited;
