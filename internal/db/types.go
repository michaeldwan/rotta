package db

// Status represents the lifecycle state of a Thing.
type Status string

const (
	StatusOpen     Status = "open"
	StatusDone     Status = "done"
	StatusCanceled Status = "canceled"
)

// Type is the authored kind of a Thing: what the row is, as opposed to where it
// is in its lifecycle (Status). It encodes the two facts nothing else can
// derive — whether planning has adopted the row as work, and whether the row
// carries its own goals or closes on the executor's judgment.
//
//	observation — uncommitted: noticed, not adopted as work. Carries no goals.
//	task        — committed, delegated: a step inside a plan, carrying no
//	              goals; the plan it roots in carries the ask.
//	plan        — committed, self-verified: carries its own goals.
//
// Type is authored on new/update/apply. The tool picks it in exactly one
// place — a create that named no type defaults to plan when the payload
// carries goals and observation when it doesn't. Nothing else derives it: no
// update, edge, or cascade ever retypes a row that already exists.
type Type string

const (
	TypeObservation Type = "observation"
	TypeTask        Type = "task"
	TypePlan        Type = "plan"
)

// EdgeType represents the semantic relationship between two Things.
type EdgeType string

const (
	EdgeTypeChildOf     EdgeType = "child_of"
	EdgeTypeBlocks      EdgeType = "blocks"
	EdgeTypeDuplicateOf EdgeType = "duplicate_of"
	EdgeTypeSupersedes  EdgeType = "supersedes"
	EdgeTypeRelatesTo   EdgeType = "relates_to"
)

// enumStrings converts a slice of a named-string enum type to []string for use
// with functions that accept []string (e.g., OxfordOr, the exported enum
// accessors).
func enumStrings[T ~string](vs []T) []string {
	out := make([]string, len(vs))
	for i, v := range vs {
		out[i] = string(v)
	}
	return out
}
