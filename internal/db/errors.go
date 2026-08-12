package db

import "github.com/michaeldwan/things/internal/thingserr"

// Re-export error types from thingserr so callers in internal/db/ and its
// tests can reference them without an extra import.

type EntityKind = thingserr.EntityKind

const (
	KindThing = thingserr.KindThing
	KindEdge  = thingserr.KindEdge
	KindGoal  = thingserr.KindGoal
)

type NotFoundError = thingserr.NotFoundError
type AmbiguousPrefixError = thingserr.AmbiguousPrefixError
type ValidationError = thingserr.ValidationError
type CycleError = thingserr.CycleError
type DuplicateEdgeError = thingserr.DuplicateEdgeError
type InvalidJSONError = thingserr.InvalidJSONError
type EdgeNotFoundError = thingserr.EdgeNotFoundError
type EmptyUpdateError = thingserr.EmptyUpdateError
type StatusConflictError = thingserr.StatusConflictError
type ClaimHeldError = thingserr.ClaimHeldError
type OpenDescendantsError = thingserr.OpenDescendantsError
type ClosureRef = thingserr.ClosureRef
type UnachievedGoalsError = thingserr.UnachievedGoalsError
type UnachievedGoalRef = thingserr.UnachievedGoalRef
type GoalsRequirePlanError = thingserr.GoalsRequirePlanError
type TaskParentError = thingserr.TaskParentError
type TaskRef = thingserr.TaskRef
type ForeignNoteParentError = thingserr.ForeignNoteParentError
type RequestTooLargeError = thingserr.RequestTooLargeError
type InternalError = thingserr.InternalError
