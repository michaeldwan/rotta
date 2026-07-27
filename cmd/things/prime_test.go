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
// contains "planned" without naming the status. observed can't use a bare word
// match — the verb is ordinary prose an agent would legitimately write about
// what it saw — so it matches only status-value context (a preceding "status"
// key/word).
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
	_, _, err = db.UpdateThing(conn, leaf.ID, db.UpdateParams{Status: &status, Message: "closed L on its achieved stamp"})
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

// TestExecutingRoutesFinishedPlanTargetThroughReady couples executing.md's Finish
// entry condition to the frontier. executing.md now names exactly one way into
// Finish — the drive loop picking the plan target off `things ready` — where it
// used to name a second, Empty frontier recognizing a target the store had held
// at `blocked`. That second route is gone with the machinery behind it, so the
// remaining one carries the whole run: if a plan whose last child just landed
// stopped surfacing on `ready`, the loop would see an empty frontier with the
// target still open, Finish would never run, and executing.md would be describing
// a route the frontier doesn't offer.
//
// This does not reconstruct the state migration 048 retired — subtree staleness
// only ever moved `achieved` stamps (migration 041 gates it on
// `s.verdict = 'achieved'`, so an approved goal survived work landing beneath
// it), and the columns it read are dropped. What's pinned here is the surviving
// route, not the removed one.
func TestExecutingRoutesFinishedPlanTargetThroughReady(t *testing.T) {
	database, err := db.Open(filepath.Join(t.TempDir(), "things.db"))
	require.NoError(t, err)
	defer database.Close()
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)

	newPlan := func(title string) db.Thing {
		t.Helper()
		thing, err := db.CreateThing(conn, db.CreateParams{
			Title:  title,
			Type:   db.TypePlan,
			Status: db.StatusOpen,
			Goals:  []db.GoalDeclaration{{Outcome: title + " outcome", Verification: title + " check"}},
		})
		require.NoError(t, err)
		_, err = db.CreateStamp(conn, thing.Goals[0].ID, db.CreateStampParams{Verdict: db.VerdictApproved})
		require.NoError(t, err)
		return thing
	}
	target := newPlan("target")
	child := newPlan("child")
	_, err = db.CreateEdge(conn, child.ID, target.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)

	// The child holds the target out of `ready` until it lands.
	ready, err := db.ListReady(conn, db.ListReadyParams{Targets: []string{target.ID}})
	require.NoError(t, err)
	require.Len(t, ready, 1)
	assert.Equal(t, child.ID, ready[0].ID, "only the child is pickable while it is open")

	_, err = db.CreateStamp(conn, child.Goals[0].ID, db.CreateStampParams{Verdict: db.VerdictAchieved})
	require.NoError(t, err)
	status := db.StatusDone
	_, _, err = db.UpdateThing(conn, child.ID, db.UpdateParams{Status: &status, Message: "child landed"})
	require.NoError(t, err)

	// The target's own goals are still only approved, and nothing knocked them
	// back — the plan surfaces as ready, which is what runs Finish.
	got, err := db.GetThing(conn, target.ID)
	require.NoError(t, err)
	assert.Equal(t, db.FrontierReady, got.Frontier,
		"children terminal and own goal approved-but-unachieved is the state Finish enters from")
	assert.Equal(t, "approved", got.Goals[0].State,
		"the child landing must not move the target's own goal — only a later stamp does that")

	ready, err = db.ListReady(conn, db.ListReadyParams{Targets: []string{target.ID}})
	require.NoError(t, err)
	require.Len(t, ready, 1)
	assert.Equal(t, target.ID, ready[0].ID, "the finished plan target is what the loop picks next")

	out, err := renderTopic("executing", "")
	require.NoError(t, err)
	assert.Contains(t, out, "Finish runs when the loop picks a ready plan target")
	assert.Contains(t, out, "re-walk every goal in the target's closure")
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
