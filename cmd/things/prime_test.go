package main

import (
	"context"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/prime"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestPrimeTopicsConsistent couples the three independent copies of the topic
// set — prime.Topics, the embedded base <topic>.md files in prime/, and the index
// line printed in header.md — so adding or renaming a topic without updating all
// three fails here instead of rotting silently (a prime.Topics name with no
// backing file that only errors at runtime, or a topic missing from the index).
func TestPrimeTopicsConsistent(t *testing.T) {
	header, err := prime.FS.ReadFile("header.md")
	require.NoError(t, err)

	// Forward: every prime.Topics name has a backing base file and an index entry.
	for _, topic := range prime.Topics {
		_, err := prime.FS.ReadFile(topic + ".md")
		assert.NoErrorf(t, err, "prime.Topics lists %q but prime/%s.md is not embedded", topic, topic)
		assert.Containsf(t, string(header), topic,
			"topic %q is not advertised in the bare-prime index line", topic)
	}

	// Reverse: every embedded .md is accounted for — a base <topic>.md must be in
	// prime.Topics (no orphan/dead file shipped to harnesses) and a fragment
	// <topic>.<harness>.md must name a known topic. header.md is the bare-prime
	// reference, not a topic. This replaces the old 1:1 length check, which no
	// longer holds now that prime/ also holds header.md, manifest.json, and
	// fragments alongside the base topic files.
	entries, err := prime.FS.ReadDir(".")
	require.NoError(t, err)
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".md") || name == "header.md" {
			continue
		}
		stem := strings.TrimSuffix(name, ".md")
		if topic, _, isFragment := strings.Cut(stem, "."); isFragment {
			assert.Containsf(t, prime.Topics, topic,
				"fragment %q names topic %q which is not in prime.Topics", name, topic)
			continue
		}
		assert.Containsf(t, prime.Topics, stem,
			"embedded base %q is not in prime.Topics (orphan/dead file shipped to harnesses)", name)
	}
}

// TestPrimeNamesNoRetiredStatus pins every embedded prime file to the live
// authored vocabulary. Migration 031 retired `planned` and `submitted` across
// the code while prime/ went untouched, so prime went on teaching a status the
// CLI rejects — and prime is installed into other projects' harnesses, so a
// retired value here breaks a primed agent's first write with a validation
// error. Migration 038 retires `observed` (renamed to `open`) the same way.
// Covers header.md, every base topic, and the per-harness fragments, which
// ship too.
// planned/submitted match is whole-word: `unplanned_child` (a frontier reason)
// contains "planned" without naming the status. observed can't use a bare
// word match — prime/verifying.md legitimately says "Record what you
// observed" (the verb, not the status) — so it matches only status-value
// context (a preceding "status" key/word).
func TestPrimeNamesNoRetiredStatus(t *testing.T) {
	retired := []*regexp.Regexp{
		regexp.MustCompile(`\bplanned\b`),
		regexp.MustCompile(`\bsubmitted\b`),
		regexp.MustCompile(`status["':= ]+observed\b`),
	}

	entries, err := prime.FS.ReadDir(".")
	require.NoError(t, err)

	var checked int
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".md") {
			continue
		}
		content, err := prime.FS.ReadFile(name)
		require.NoErrorf(t, err, "reading embedded %s", name)
		checked++
		for _, status := range retired {
			assert.NotRegexpf(t, status, string(content),
				"prime/%s names the retired status %q, which the CLI rejects "+
					"(validStatuses is open/done/canceled) — an agent copying "+
					"this example gets a validation error", name, status)
		}
	}
	assert.NotZero(t, checked, "no embedded prime files were checked")
}

// TestPrimeHeaderNamesEveryFrontierReason pins header.md's frontier_reasons
// enumeration to the vocabulary the derivation actually emits. Migration 040
// shipped `ancestor_unapproved` and `no_goals` while header.md went on listing
// five reasons, so a primed agent reading a blocked thing met a reason the
// documentation never mentioned. There's no way to explain a `blocked` frontier
// from prime alone if prime doesn't name the reason, and prime is installed into
// other projects' harnesses where this doc is all an agent has.
func TestPrimeHeaderNamesEveryFrontierReason(t *testing.T) {
	header, err := prime.FS.ReadFile("header.md")
	require.NoError(t, err)
	for _, reason := range db.FrontierReasonTypes() {
		assert.Containsf(t, string(header), string(reason),
			"frontier reason %q is emitted by the derivation but never named in prime/header.md", reason)
	}
}

// TestRenderTopicNeutralIsBase guards that a topic rendered for the
// harness-neutral (empty) harness is byte-for-byte the base <topic>.md, and
// that a topic with no fragment for a given harness also renders as the base —
// so the fragment mechanism can't perturb topics that don't define one.
// executing is excluded — it ships harness fragments by design.
func TestRenderTopicNeutralIsBase(t *testing.T) {
	for _, topic := range prime.Topics {
		base, err := prime.FS.ReadFile(topic + ".md")
		require.NoError(t, err)
		for _, harness := range primeHarnesses {
			if topic == "executing" && harness != "" {
				continue // executing has fragments for some harnesses
			}
			got, err := renderTopic(topic, harness)
			require.NoError(t, err)
			assert.Equalf(t, string(base), got,
				"topic %q must render as its base for harness %q", topic, harness)
		}
	}
}

// TestRenderExecutingHarnessFragments pins the harness-specific assembly of the
// executing topic: pi gets the transport-only warning, claude-code gets the
// Workflow note, and neither marker appears in the other's output or the neutral
// variant.
func TestRenderExecutingHarnessFragments(t *testing.T) {
	const piMarker = "Pi: extension subagents are transport only"
	const ccMarker = "Workflow tool"

	render := func(harness string) string {
		out, err := renderTopic("executing", harness)
		require.NoError(t, err)
		return out
	}

	pi := render("pi")
	assert.Contains(t, pi, piMarker, "pi variant must carry the transport-only warning")
	assert.NotContains(t, pi, ccMarker, "pi variant must not carry the Workflow note")

	cc := render("claude-code")
	assert.Contains(t, cc, ccMarker, "claude-code variant must carry the Workflow note")
	assert.NotContains(t, cc, piMarker, "claude-code variant must not carry the Pi section")

	for _, neutral := range []string{"", "opencode", "codex"} {
		out := render(neutral)
		assert.NotContainsf(t, out, piMarker, "neutral variant (%q) must omit the Pi section", neutral)
		assert.NotContainsf(t, out, ccMarker, "neutral variant (%q) must omit the Workflow note", neutral)
	}
}

// TestExecutingClosesMembersAndResumes couples the execution guide to the frontier
// it describes. L is reviewable but still nonterminal: it blocks M, leaves
// ready(plan) empty, and must be landed before M becomes ready. Under the drive
// loop the orchestrator closes each verified member itself, so landing L is what
// resumes the drive at M; the guide must say the run closes verified work and halts
// once at the target, not that it pauses each leaf for a human.
func TestExecutingClosesMembersAndResumes(t *testing.T) {
	database, err := db.Open(filepath.Join(t.TempDir(), "things.db"))
	require.NoError(t, err)
	defer database.Close()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)

	newThing := func(title string) db.Thing {
		t.Helper()
		thing, err := db.CreateThing(conn, db.CreateParams{
			Title:  title,
			Status: db.StatusOpen,
			Goals:  []db.GoalDeclaration{{Outcome: title + " outcome", Verification: title + " check"}},
		})
		require.NoError(t, err)
		_, err = db.CreateStamp(conn, thing.Goals[0].ID, db.CreateStampParams{Verdict: db.VerdictApproved})
		require.NoError(t, err)
		return thing
	}
	plan := newThing("plan")
	leaf := newThing("L")
	blocked := newThing("M")
	for _, edge := range []struct {
		source string
		target string
		typ    db.EdgeType
	}{
		{source: leaf.ID, target: plan.ID, typ: db.EdgeTypeChildOf},
		{source: blocked.ID, target: plan.ID, typ: db.EdgeTypeChildOf},
		{source: leaf.ID, target: blocked.ID, typ: db.EdgeTypeBlocks},
	} {
		_, err := db.CreateEdge(conn, edge.source, edge.target, db.CreateEdgeParams{Type: edge.typ})
		require.NoError(t, err)
	}
	_, err = db.CreateStamp(conn, leaf.Goals[0].ID, db.CreateStampParams{Verdict: db.VerdictAchieved})
	require.NoError(t, err)

	ready, err := db.ListReady(conn, db.ListReadyParams{Targets: []string{plan.ID}})
	require.NoError(t, err)
	assert.Empty(t, ready, "L is reviewable and M is blocked, so no closure member is ready")

	leaf, err = db.GetThing(conn, leaf.ID)
	require.NoError(t, err)
	assert.Equal(t, db.FrontierReviewable, leaf.Frontier)
	blocked, err = db.GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, db.FrontierBlocked, blocked.Frontier)

	status := db.StatusDone
	_, _, err = db.UpdateThing(conn, leaf.ID, db.UpdateParams{Status: &status, Message: "closed L on the fresh-eyes stamp"})
	require.NoError(t, err)
	ready, err = db.ListReady(conn, db.ListReadyParams{Targets: []string{plan.ID}})
	require.NoError(t, err)
	require.Len(t, ready, 1)
	assert.Equal(t, blocked.ID, ready[0].ID, "closing L (its goals achieved) resumes the drive at M")

	out, err := renderTopic("executing", "")
	require.NoError(t, err)
	assert.Contains(t, out, "Empty frontier — complete or stuck")
	assert.Contains(t, out, "The run halts exactly once per target")
	assert.Contains(t, out, "the orchestrator closes verified work")
	assert.Contains(t, out, "resumes with the original target")
}

// TestExecutingRoutesMixedApprovedAndSubtreeStaleGoalsToFinish couples the
// empty-frontier procedure to the mixed state it must recognize. A fresh
// approved goal needs the same Finish walk as a sibling whose achievement lapsed
// when the committed subtree moved (also reading approved, but stale); it
// doesn't make an otherwise settled target stuck.
func TestExecutingRoutesMixedApprovedAndSubtreeStaleGoalsToFinish(t *testing.T) {
	database, err := db.Open(filepath.Join(t.TempDir(), "things.db"))
	require.NoError(t, err)
	defer database.Close()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)

	plan, err := db.CreateThing(conn, db.CreateParams{
		Title: "mixed goal target",
		Goals: []db.GoalDeclaration{
			{Outcome: "first outcome", Verification: "first check"},
			{Outcome: "second outcome", Verification: "second check"},
		},
	})
	require.NoError(t, err)
	for _, goal := range plan.Goals {
		_, err = db.CreateStamp(conn, goal.ID, db.CreateStampParams{Verdict: db.VerdictApproved})
		require.NoError(t, err)
	}
	_, err = db.CreateStamp(conn, plan.Goals[0].ID, db.CreateStampParams{Verdict: db.VerdictAchieved})
	require.NoError(t, err)

	var task db.Thing
	require.NoError(t, db.WithTx(conn, func() error {
		task, err = db.CreateThing(conn, db.CreateParams{Title: "completed work", Type: db.TypeTask})
		if err != nil {
			return err
		}
		_, err = db.CreateEdge(conn, task.ID, plan.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
		return err
	}))
	done := db.StatusDone
	_, _, err = db.UpdateThing(conn, task.ID, db.UpdateParams{Status: &done, Message: "completed"})
	require.NoError(t, err)

	plan, err = db.GetThing(conn, plan.ID)
	require.NoError(t, err)
	require.Len(t, plan.Goals, 2)
	assert.Equal(t, db.FrontierBlocked, plan.Frontier)
	assert.Equal(t, "approved", plan.Goals[0].State, "the achievement lapsed; the approval it was built on stands")
	assert.True(t, plan.Goals[0].IsStale)
	assert.False(t, plan.Goals[0].IsContentStale)
	assert.Equal(t, "approved", plan.Goals[1].State)
	assert.False(t, plan.Goals[1].IsStale)
	assert.Equal(t, []db.FrontierReason{{
		Type:    db.FrontierReasonGoalUnapproved,
		ThingID: plan.Goals[0].ID,
	}}, plan.FrontierReasons)
	ready, err := db.ListReady(conn, db.ListReadyParams{Targets: []string{plan.ID}})
	require.NoError(t, err)
	assert.Empty(t, ready, "the stale achievement keeps the target out of ready")

	out, err := renderTopic("executing", "")
	require.NoError(t, err)
	assert.Contains(t, out, "Other goals may still be fresh at `approved`")
	assert.Contains(t, out, "every own goal reads `state:\"approved\"` or `state:\"achieved\"`")
	assert.Contains(t, out, "at least one goal reads `state:\"approved\"` with `is_stale:true`")
	assert.Contains(t, out, "consists exactly of `goal_unapproved` entries")

	for _, goal := range plan.Goals {
		_, err = db.CreateStamp(conn, goal.ID, db.CreateStampParams{Verdict: db.VerdictAchieved})
		require.NoError(t, err)
	}
	plan, err = db.GetThing(conn, plan.ID)
	require.NoError(t, err)
	assert.Equal(t, db.FrontierReviewable, plan.Frontier,
		"Finish can re-verify the stale achievement and verify the fresh approval together")
}

// TestPrimeNoTemplateDirectives guards that no {{...}} template conditional
// survives in any embedded prime file — harness branching is now base+fragment
// assembly, not inline templating.
func TestPrimeNoTemplateDirectives(t *testing.T) {
	entries, err := prime.FS.ReadDir(".")
	require.NoError(t, err)
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".md") {
			continue
		}
		body, err := prime.FS.ReadFile(e.Name())
		require.NoError(t, err)
		assert.NotContainsf(t, string(body), "{{", "%s must not contain template directives", e.Name())
	}
}
