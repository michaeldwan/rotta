package db

// Status represents the lifecycle state of a Thing.
type Status string

const (
	StatusObserved  Status = "observed"
	StatusPlanned   Status = "planned"
	StatusActive    Status = "active"
	StatusSubmitted Status = "submitted"
	StatusDone      Status = "done"
	StatusCanceled  Status = "canceled"
)

// EdgeType represents the semantic relationship between two Things.
type EdgeType string

const (
	EdgeTypeChildOf       EdgeType = "child_of"
	EdgeTypeContributesTo EdgeType = "contributes_to"
	EdgeTypeBlocks        EdgeType = "blocks"
	EdgeTypeDuplicateOf   EdgeType = "duplicate_of"
	EdgeTypeSupersedes    EdgeType = "supersedes"
	EdgeTypeRelatesTo     EdgeType = "relates_to"
	EdgeTypeAddresses     EdgeType = "addresses"
)

// ThingType represents the top-level type of a Thing.
type ThingType string

const (
	ThingTypeWork ThingType = "work"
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
