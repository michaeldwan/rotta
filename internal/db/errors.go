package db

import "fmt"

// EntityKind identifies the type of entity in a NotFoundError.
type EntityKind string

const (
	KindThing EntityKind = "thing"
	KindEdge  EntityKind = "edge"
)

// NotFoundError is returned when a lookup finds no matching record.
type NotFoundError struct {
	Kind EntityKind
	ID   string // the identifier that was looked up
}

func (e *NotFoundError) Error() string {
	return fmt.Sprintf("%s not found: %s", e.Kind, e.ID)
}

// AmbiguousPrefixError is returned when a prefix matches multiple things.
type AmbiguousPrefixError struct {
	Prefix  string
	Matches []string // IDs of the first N matches
}

func (e *AmbiguousPrefixError) Error() string {
	if len(e.Matches) >= 2 {
		return fmt.Sprintf("ambiguous prefix %q: matches %s and %s", e.Prefix, e.Matches[0], e.Matches[1])
	}
	return fmt.Sprintf("ambiguous prefix %q", e.Prefix)
}
