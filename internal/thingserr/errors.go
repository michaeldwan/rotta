// Package thingserr defines structured error types for the things system.
//
// Every error that exits the system should implement the Structured interface.
// Consumers (CLI, future HTTP API, etc.) call ErrorCode and ErrorDetail to
// produce machine-readable output without type-switching on concrete types.
package thingserr

import (
	"errors"
	"fmt"
	"strings"
)

// Structured is the interface that all things errors implement.
// Any error satisfying this interface can be serialized to a
// machine-readable representation by any output layer (CLI, HTTP, etc.).
//
// Intentionally small — resist adding methods. Prefer adding fields to
// ErrorDetail rather than growing this interface.
type Structured interface {
	error
	ErrorCode() string
	ErrorDetail() map[string]any
}

// Compile-time checks: every error type satisfies Structured.
var (
	_ Structured = (*NotFoundError)(nil)
	_ Structured = (*AmbiguousPrefixError)(nil)
	_ Structured = (*ValidationError)(nil)
	_ Structured = (*CycleError)(nil)
	_ Structured = (*DuplicateEdgeError)(nil)
	_ Structured = (*InvalidJSONError)(nil)
	_ Structured = (*EmptyUpdateError)(nil)
	_ Structured = (*EdgeNotFoundError)(nil)
	_ Structured = (*StatusConflictError)(nil)
	_ Structured = (*ClaimHeldError)(nil)
	_ Structured = (*OpenDescendantsError)(nil)
	_ Structured = (*UnachievedGoalsError)(nil)
	_ Structured = (*GoalsRequirePlanError)(nil)
	_ Structured = (*TaskParentError)(nil)
	_ Structured = (*RequestTooLargeError)(nil)
	_ Structured = (*InternalError)(nil)
)

// AsStructured extracts a Structured error from err's chain via errors.As.
// If no Structured error is found, it wraps err in an InternalError.
// Callers are guaranteed a non-nil Structured result.
//
// Returns the Structured interface rather than a concrete type because the
// underlying type varies. Callers needing the specific error type should
// use errors.As on the original error, not on the result of this function.
func AsStructured(err error) Structured {
	if se, ok := errors.AsType[Structured](err); ok {
		return se
	}
	return &InternalError{Err: err}
}

// EntityKind identifies the type of entity in a NotFoundError.
type EntityKind string

const (
	KindThing EntityKind = "thing"
	KindEdge  EntityKind = "edge"
	KindGoal  EntityKind = "goal"
)

// NotFoundError is returned when a lookup finds no matching record.
type NotFoundError struct {
	Kind EntityKind
	ID   string // the identifier that was looked up
}

func (e *NotFoundError) Error() string {
	return fmt.Sprintf("%s not found: %s", e.Kind, e.ID)
}

func (e *NotFoundError) ErrorCode() string { return "not_found" }

func (e *NotFoundError) ErrorDetail() map[string]any {
	return map[string]any{"kind": string(e.Kind), "id": e.ID}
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

func (e *AmbiguousPrefixError) ErrorCode() string { return "ambiguous_prefix" }

func (e *AmbiguousPrefixError) ErrorDetail() map[string]any {
	return map[string]any{"prefix": e.Prefix, "matches": e.Matches}
}

// ValidationError is returned when user input fails validation.
// Field identifies which input field is invalid (empty string for general validation).
type ValidationError struct {
	Field   string // e.g. "title", "status", "type"
	Message string // human-readable description
}

func (e *ValidationError) Error() string {
	if e.Field != "" {
		return fmt.Sprintf("%s: %s", e.Field, e.Message)
	}
	return e.Message
}

func (e *ValidationError) ErrorCode() string { return "validation" }

func (e *ValidationError) ErrorDetail() map[string]any {
	d := map[string]any{"message": e.Message}
	if e.Field != "" {
		d["field"] = e.Field
	}
	return d
}

// CycleError is returned when creating an edge would introduce a cycle
// in a directed graph (child_of or blocks).
type CycleError struct {
	EdgeType string // the edge type where the cycle was detected
	SourceID string
	TargetID string
}

func (e *CycleError) Error() string {
	return fmt.Sprintf("edge would create a cycle in %s graph", e.EdgeType)
}

func (e *CycleError) ErrorCode() string { return "cycle" }

func (e *CycleError) ErrorDetail() map[string]any {
	return map[string]any{
		"edge_type": e.EdgeType,
		"source_id": e.SourceID,
		"target_id": e.TargetID,
	}
}

// DuplicateEdgeError is returned when an identical edge already exists.
type DuplicateEdgeError struct {
	SourceID string
	TargetID string
	EdgeType string
}

func (e *DuplicateEdgeError) Error() string {
	return fmt.Sprintf("edge already exists: %s -[%s]-> %s", e.SourceID, e.EdgeType, e.TargetID)
}

func (e *DuplicateEdgeError) ErrorCode() string { return "duplicate_edge" }

func (e *DuplicateEdgeError) ErrorDetail() map[string]any {
	return map[string]any{
		"source_id": e.SourceID,
		"target_id": e.TargetID,
		"edge_type": e.EdgeType,
	}
}

// InvalidJSONError is returned when the input JSON cannot be parsed
// or contains unknown fields.
type InvalidJSONError struct {
	Detail string // the underlying parse error message
}

func (e *InvalidJSONError) Error() string {
	return fmt.Sprintf("invalid JSON: %s", e.Detail)
}

func (e *InvalidJSONError) ErrorCode() string { return "invalid_json" }

func (e *InvalidJSONError) ErrorDetail() map[string]any {
	return map[string]any{"message": e.Detail}
}

// EmptyUpdateError is returned when an update payload contains no fields to change.
type EmptyUpdateError struct{}

func (e *EmptyUpdateError) Error() string {
	return "empty update: no fields to change"
}

func (e *EmptyUpdateError) ErrorCode() string { return "empty_update" }

func (e *EmptyUpdateError) ErrorDetail() map[string]any { return map[string]any{} }

// EdgeNotFoundError is returned when an edge lookup finds no matching record.
// Separate from NotFoundError because edges are identified by a triple, not a single ID.
type EdgeNotFoundError struct {
	SourceID string
	TargetID string
	EdgeType string
}

func (e *EdgeNotFoundError) Error() string {
	return fmt.Sprintf("edge not found: %s -[%s]-> %s", e.SourceID, e.EdgeType, e.TargetID)
}

func (e *EdgeNotFoundError) ErrorCode() string { return "not_found" }

func (e *EdgeNotFoundError) ErrorDetail() map[string]any {
	return map[string]any{
		"kind":      "edge",
		"source_id": e.SourceID,
		"target_id": e.TargetID,
		"edge_type": e.EdgeType,
	}
}

// StatusConflictError is returned when a guarded status update finds the row no
// longer holding the status the caller observed (the compare-and-swap miss). It
// carries the current stored status so the caller can show the human what the
// row actually holds. Distinct from a validation error: the input was valid, the
// row just moved underneath it.
type StatusConflictError struct {
	Expected string // the status the caller observed (the `from` guard)
	Current  string // the status the row actually holds now
}

func (e *StatusConflictError) Error() string {
	return fmt.Sprintf("status conflict: expected %q, current is %q", e.Expected, e.Current)
}

func (e *StatusConflictError) ErrorCode() string { return "conflict" }

func (e *StatusConflictError) ErrorDetail() map[string]any {
	return map[string]any{"expected": e.Expected, "current": e.Current}
}

// ClaimHeldError is returned when SetClaim finds a live claim on the thing held
// by a different session. A claim is a coordination lease: admission rejects
// only on this held-by-another case, never on the thing's lifecycle state — a
// re-claim by the same session that already holds it is not this error, it's
// an idempotent no-op.
type ClaimHeldError struct {
	ThingID string
	Holder  string // the session currently holding the claim
}

func (e *ClaimHeldError) Error() string {
	return fmt.Sprintf("%s is already claimed by session %q", e.ThingID, e.Holder)
}

func (e *ClaimHeldError) ErrorCode() string { return "claim_held" }

func (e *ClaimHeldError) ErrorDetail() map[string]any {
	return map[string]any{"thing_id": e.ThingID, "holder": e.Holder}
}

// ClosureRef is the slim descendant reference an OpenDescendantsError carries in
// its detail: enough to name a stranded descendant without re-querying the row.
// It mirrors db.ClosureDescendant, redeclared here so thingserr stays free of a
// db import (db depends on thingserr, not the reverse).
type ClosureRef struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"`
}

// OpenDescendantsError is returned when marking a parent done while open child_of
// descendants remain — done is a strict completion gate (open decomposition
// contradicts "complete"), so it lists the descendants that must be closed first.
// Cancel and delete cascade by default and never raise it.
type OpenDescendantsError struct {
	// Op names the refused operation for the message — currently only "mark done".
	Op string
	// Open are the open descendants that must be closed first.
	Open []ClosureRef
}

func (e *OpenDescendantsError) Error() string {
	refs := make([]string, len(e.Open))
	for i, d := range e.Open {
		refs[i] = fmt.Sprintf("%s (%s)", d.ID, d.Title)
	}
	return fmt.Sprintf("cannot %s: %d open descendant(s) must be closed first: %s", e.Op, len(e.Open), strings.Join(refs, ", "))
}

func (e *OpenDescendantsError) ErrorCode() string { return "open_descendants" }

func (e *OpenDescendantsError) ErrorDetail() map[string]any {
	open := make([]map[string]any, len(e.Open))
	for i, d := range e.Open {
		open[i] = map[string]any{"id": d.ID, "title": d.Title, "status": d.Status}
	}
	return map[string]any{"open_descendants": open}
}

// UnachievedGoalRef is the slim goal reference an UnachievedGoalsError carries
// in its detail: enough to name a goal blocking the transition without
// re-querying the row.
type UnachievedGoalRef struct {
	ID      string `json:"id"`
	Outcome string `json:"outcome"`
	State   string `json:"state"`
	Stale   bool   `json:"stale"`
	// HumanCheckable marks a goal only a human may stamp. Carried here so the
	// message does not tell an agent to go achieve a goal it must not touch.
	HumanCheckable bool `json:"human_checkable"`
}

// UnachievedGoalsError is returned when a transition to done finds no goal, or
// finds a goal that isn't achieved. done asserts an outcome was
// verified; with nothing achieved there is nothing to consider done. Canceled
// carries no such requirement — it applies to anything, including goalless
// things — so this error is specific to the done transition.
type UnachievedGoalsError struct {
	ThingID string
	// Unachieved lists each goal blocking the transition. Empty when the thing
	// has no goals at all.
	Unachieved []UnachievedGoalRef
}

func (e *UnachievedGoalsError) Error() string {
	if len(e.Unachieved) == 0 {
		return fmt.Sprintf("cannot mark %s done: it has no goals, so there is nothing to consider done — plan it (give it a goal and achieve it) or cancel it", e.ThingID)
	}
	refs := make([]string, len(e.Unachieved))
	human := 0
	for i, g := range e.Unachieved {
		state := g.State
		if g.Stale {
			state += ", stale"
		}
		if g.HumanCheckable {
			state += ", human_checkable"
			human++
		}
		refs[i] = fmt.Sprintf("%s (%s)", g.ID, state)
	}
	remedy := "plan it (finish and stamp them achieved) or cancel it"
	if human == len(e.Unachieved) {
		remedy = "only the human may stamp these — surface the plan for review, do not stamp them yourself"
	} else if human > 0 {
		remedy = "finish and stamp the rest achieved, then surface the plan for review — the human_checkable ones are the human's to stamp, not yours"
	}
	return fmt.Sprintf("cannot mark %s done: %d goal(s) not achieved: %s — %s",
		e.ThingID, len(e.Unachieved), strings.Join(refs, ", "), remedy)
}

func (e *UnachievedGoalsError) ErrorCode() string { return "unachieved_goals" }

func (e *UnachievedGoalsError) ErrorDetail() map[string]any {
	unachieved := make([]map[string]any, len(e.Unachieved))
	for i, g := range e.Unachieved {
		unachieved[i] = map[string]any{"id": g.ID, "outcome": g.Outcome, "state": g.State, "stale": g.Stale, "human_checkable": g.HumanCheckable}
	}
	return map[string]any{"thing_id": e.ThingID, "unachieved_goals": unachieved}
}

// GoalsRequirePlanError is returned when a write would leave a thing holding
// live goals at a type other than "plan" — the first type invariant. Declaring
// a goal is planning starting, so the row that carries goals is the row that
// carries the plan type. It covers both directions of the same final state:
// landing goals on an observation or a task, and demoting a plan whose goals
// are still live.
type GoalsRequirePlanError struct {
	ThingID string
	// Type is the type the write would leave the thing at.
	Type string
	// GoalIDs are the live goals that would be left behind, so a demote names
	// exactly what to tombstone.
	GoalIDs []string
}

func (e *GoalsRequirePlanError) Error() string {
	return fmt.Sprintf("%s would be left at type %q with %d live goal(s) (%s): goals require type \"plan\" — set type in the same payload, or remove the goals in it",
		e.ThingID, e.Type, len(e.GoalIDs), strings.Join(e.GoalIDs, ", "))
}

func (e *GoalsRequirePlanError) ErrorCode() string { return "goals_require_plan" }

func (e *GoalsRequirePlanError) ErrorDetail() map[string]any {
	return map[string]any{"thing_id": e.ThingID, "type": e.Type, "goal_ids": e.GoalIDs}
}

// TaskRef is the slim thing reference TaskParentError carries in its detail:
// enough to name an unparented task without re-querying the row.
type TaskRef struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// TaskParentError is returned when a write would leave a live task without a
// live plan-or-task child_of parent — the second type invariant. A task is a
// step inside a plan, verified by the plan that contains it, so a root task or
// a task under an observation has nothing to verify it. Tasks may nest under
// tasks; acyclicity makes the chain root in a plan.
type TaskParentError struct {
	// Tasks are every task the write would strand, named together so one error
	// covers a retype that orphans several children.
	Tasks []TaskRef
}

func (e *TaskParentError) Error() string {
	refs := make([]string, len(e.Tasks))
	for i, t := range e.Tasks {
		refs[i] = fmt.Sprintf("%s (%s)", t.ID, t.Title)
	}
	return fmt.Sprintf("%d task(s) left with no live plan or task parent: %s — in the same call, give each one a live plan or task parent (link one, or keep the one this write takes away), or take it out of the rule: retype it \"observation\", or close it too. A new task's link needs the id the create returns, so use apply.",
		len(e.Tasks), strings.Join(refs, ", "))
}

func (e *TaskParentError) ErrorCode() string { return "task_parent_required" }

func (e *TaskParentError) ErrorDetail() map[string]any {
	tasks := make([]map[string]any, len(e.Tasks))
	for i, t := range e.Tasks {
		tasks[i] = map[string]any{"id": t.ID, "title": t.Title}
	}
	return map[string]any{"tasks": tasks}
}

// RequestTooLargeError is returned when a request body exceeds the server's
// size cap. Distinct from InvalidJSONError: the body may be perfectly valid
// JSON, just too big — so it maps to 413, not the malformed-input 400.
type RequestTooLargeError struct {
	Limit int64 // the byte cap that was exceeded
}

func (e *RequestTooLargeError) Error() string {
	return fmt.Sprintf("request body exceeds %d-byte limit", e.Limit)
}

func (e *RequestTooLargeError) ErrorCode() string { return "too_large" }

func (e *RequestTooLargeError) ErrorDetail() map[string]any {
	return map[string]any{"limit": e.Limit}
}

// InternalError wraps an unexpected error that doesn't implement Structured.
// This is the catch-all — every error that exits the system is guaranteed
// to be Structured, even infrastructure/IO failures.
type InternalError struct {
	Err error
}

func (e *InternalError) Error() string { return e.Err.Error() }
func (e *InternalError) Unwrap() error { return e.Err }

func (e *InternalError) ErrorCode() string { return "internal" }

func (e *InternalError) ErrorDetail() map[string]any { return map[string]any{} }
