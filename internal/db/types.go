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

// statusStrings converts a []Status slice to []string for use with functions
// that accept []string (e.g., oxfordOr).
func statusStrings(ss []Status) []string {
	out := make([]string, len(ss))
	for i, s := range ss {
		out[i] = string(s)
	}
	return out
}

// edgeTypeStrings converts a []EdgeType slice to []string.
func edgeTypeStrings(es []EdgeType) []string {
	out := make([]string, len(es))
	for i, e := range es {
		out[i] = string(e)
	}
	return out
}

// thingTypeStrings converts a []ThingType slice to []string.
func thingTypeStrings(ts []ThingType) []string {
	out := make([]string, len(ts))
	for i, t := range ts {
		out[i] = string(t)
	}
	return out
}
