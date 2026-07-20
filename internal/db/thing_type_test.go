package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// --- creation default ------------------------------------------------------

// TestCreateThingTypeDefault covers the one place the tool picks a type: a
// create that didn't author one. Goals in the payload mean planning has started,
// so the row is a plan; a goalless create is a noticing.
func TestCreateThingTypeDefault(t *testing.T) {
	_, conn := connForTest(t)

	bare, err := CreateThing(conn, CreateParams{Title: "noticed something"})
	require.NoError(t, err)
	assert.Equal(t, TypeObservation, bare.Type, "a goalless create defaults to observation")

	withGoals, err := CreateThing(conn, CreateParams{
		Title: "shaped work",
		Goals: []GoalDeclaration{{Outcome: "ship it", Verification: "run the check"}},
	})
	require.NoError(t, err)
	assert.Equal(t, TypePlan, withGoals.Type, "goals in the payload default the create to plan")

	// The default is only a fallback: an explicit type wins.
	explicitPlan, err := CreateThing(conn, CreateParams{Title: "proto-plan", Type: TypePlan})
	require.NoError(t, err)
	assert.Equal(t, TypePlan, explicitPlan.Type, "a goalless plan is legal — it is the mid-shaping state")

	explicitTask := mkTask(t, conn, "a step", explicitPlan.ID)
	assert.Equal(t, TypeTask, explicitTask.Type, "an explicit type beats the goalless default")

	// The goals-present default can't be overridden downward: naming observation
	// while carrying goals is invariant 1's central violation, refused with the
	// authored fix rather than silently retyped.
	_, err = CreateThing(conn, CreateParams{
		Title: "explicitly uncommitted",
		Type:  TypeObservation,
		Goals: []GoalDeclaration{{Outcome: "ship it", Verification: "run the check"}},
	})
	var goalsErr *GoalsRequirePlanError
	require.ErrorAs(t, err, &goalsErr)
}

func TestCreateThingRejectsUnknownType(t *testing.T) {
	_, conn := connForTest(t)

	_, err := CreateThing(conn, CreateParams{Title: "bad", Type: Type("epic")})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
}

// TestCreateThingTypeRoundTrips proves the authored type is stored, not just
// echoed on the create confirmation.
func TestCreateThingTypeRoundTrips(t *testing.T) {
	_, conn := connForTest(t)

	plan, err := CreateThing(conn, CreateParams{Title: "the plan", Type: TypePlan})
	require.NoError(t, err)
	created := mkTask(t, conn, "a step", plan.ID)

	read, err := GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, TypeTask, read.Type)
}

// --- update ----------------------------------------------------------------

// TestUpdateThingRetypesOnlyWhenNamed pins the authored-write rule: type moves
// when the payload names it and never as a side effect of anything else in the
// same update.
func TestUpdateThingRetypesOnlyWhenNamed(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "noticed something"})
	require.NoError(t, err)
	require.Equal(t, TypeObservation, thing.Type)

	// An update that adds goals but doesn't name type is refused rather than
	// silently promoted — the tool never writes type on the author's behalf.
	goals := []GoalDeclaration{{Outcome: "ship it", Verification: "run the check"}}
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Goals: &goals})
	var goalsErr *GoalsRequirePlanError
	require.ErrorAs(t, err, &goalsErr)

	after, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, TypeObservation, after.Type, "a refused update writes nothing")
	assert.Empty(t, after.Goals)

	// Naming the type in the same payload promotes in place.
	plan := TypePlan
	updated, _, err := UpdateThing(conn, thing.ID, UpdateParams{Type: &plan, Goals: &goals})
	require.NoError(t, err)
	assert.Equal(t, TypePlan, updated.Type)

	// An update that names no type leaves it alone.
	updated, _, err = UpdateThing(conn, thing.ID, UpdateParams{Title: new("shaped work")})
	require.NoError(t, err)
	assert.Equal(t, TypePlan, updated.Type, "an unrelated edit does not retype the thing")

	// The id, goals, and provenance survive the promotion — it is in place.
	assert.Equal(t, thing.ID, updated.ID)
	assert.Len(t, updated.Goals, 1, "a retype keeps the thing's goals")
}

func TestUpdateThingRejectsUnknownType(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "a thing"})
	require.NoError(t, err)

	bogus := Type("epic")
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Type: &bogus})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)

	after, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, TypeObservation, after.Type, "a rejected retype writes nothing")
}

// --- list filters ----------------------------------------------------------

// typeFixture seeds one row of each type, an unparented plan, and a child under
// it, so the type and unparented filters can be checked against an exact
// expected set rather than a count.
func typeFixture(t *testing.T, conn *sqlite.Conn) {
	t.Helper()
	// One transaction so the task is parented by the end of it — the invariants
	// read the batch's final state, not each op in isolation.
	err := WithTx(conn, func() error {
		mk := func(title string, typ Type) (Thing, error) {
			return CreateThing(conn, CreateParams{Title: title, Type: typ})
		}
		rootPlan, err := mk("root plan", TypePlan)
		if err != nil {
			return err
		}
		childTask, err := mk("child task", TypeTask)
		if err != nil {
			return err
		}
		childObs, err := mk("child observation", TypeObservation)
		if err != nil {
			return err
		}
		if _, err := mk("loose observation", TypeObservation); err != nil {
			return err
		}
		if _, err := mk("loose plan", TypePlan); err != nil {
			return err
		}
		for _, child := range []Thing{childTask, childObs} {
			if _, err := CreateEdge(conn, child.ID, rootPlan.ID, CreateEdgeParams{Type: EdgeTypeChildOf}); err != nil {
				return err
			}
		}
		return nil
	})
	require.NoError(t, err)
}

func TestListThingsFilterByType(t *testing.T) {
	_, conn := connForTest(t)
	typeFixture(t, conn)

	plans, err := ListThings(conn, ListParams{Type: []Type{TypePlan}})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{"root plan", "loose plan"}, thingTitles(plans))

	// any-of, like status.
	both, err := ListThings(conn, ListParams{Type: []Type{TypePlan, TypeTask}})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{"root plan", "loose plan", "child task"}, thingTitles(both))

	none, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	assert.Len(t, none, 5, "an empty type filter constrains nothing")
}

// TestListThingsFilterByTypeComposesWithStatus pins the type filter against a
// widened status set: type narrows within whatever status selected, so a
// terminal plan is reachable only when status is widened to include it.
func TestListThingsFilterByTypeComposesWithStatus(t *testing.T) {
	_, conn := connForTest(t)

	live, err := CreateThing(conn, CreateParams{Title: "live plan", Type: TypePlan})
	require.NoError(t, err)
	closed, err := CreateThing(conn, CreateParams{Title: "closed plan", Type: TypePlan})
	require.NoError(t, err)
	_, _, err = UpdateThing(conn, closed.ID, UpdateParams{
		Status:  new(StatusCanceled),
		Message: "not doing it",
	})
	require.NoError(t, err)
	require.NotEmpty(t, live.ID)

	// Default (live) status set: the canceled plan is out.
	got, err := ListThings(conn, ListParams{Type: []Type{TypePlan}})
	require.NoError(t, err)
	assert.Equal(t, []string{"live plan"}, thingTitles(got))

	// Widen status and it comes back, still narrowed to plans.
	got, err = ListThings(conn, ListParams{
		Type:   []Type{TypePlan},
		Status: []Status{StatusOpen, StatusCanceled},
	})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{"live plan", "closed plan"}, thingTitles(got))
}

func TestListThingsFilterByTypeRejectsUnknownValue(t *testing.T) {
	_, conn := connForTest(t)

	_, err := ListThings(conn, ListParams{Type: []Type{Type("epic")}})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
}

func TestListThingsFilterUnparented(t *testing.T) {
	_, conn := connForTest(t)
	typeFixture(t, conn)

	roots, err := ListThings(conn, ListParams{Unparented: true})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{"root plan", "loose observation", "loose plan"}, thingTitles(roots),
		"unparented keeps only things with no live child_of parent")

	// Composed with type, this is the inbox query.
	inbox, err := ListThings(conn, ListParams{Type: []Type{TypeObservation}, Unparented: true})
	require.NoError(t, err)
	assert.Equal(t, []string{"loose observation"}, thingTitles(inbox))
}

// TestListThingsFilterUnparentedIgnoresTombstonedEdges pins the "live parent"
// half of the predicate: unlinking a child makes it a root again, the same way
// the forest treats it.
func TestListThingsFilterUnparentedIgnoresTombstonedEdges(t *testing.T) {
	_, conn := connForTest(t)

	parent, err := CreateThing(conn, CreateParams{Title: "parent"})
	require.NoError(t, err)
	child, err := CreateThing(conn, CreateParams{Title: "child"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)

	roots, err := ListThings(conn, ListParams{Unparented: true})
	require.NoError(t, err)
	require.Equal(t, []string{"parent"}, thingTitles(roots), "precondition: the child has a live parent")

	_, err = DeleteEdge(conn, child.ID, parent.ID, DeleteEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)

	roots, err = ListThings(conn, ListParams{Unparented: true})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{"parent", "child"}, thingTitles(roots),
		"a tombstoned child_of edge leaves the child unparented")
}
