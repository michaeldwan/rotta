package main

import (
	"context"
	"fmt"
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

// TestRenderTopicIsBasePlusFills guards that renderTopic adds nothing beyond the
// base <topic>.md and the values that topic substitutes into its own sentences.
// A topic with no fragment for a given harness — including the harness-neutral
// empty one — must render as that filled base, so the fragment mechanism can't
// perturb a topic that defines no fragment, and substitution can't leak into a
// topic other than planning. executing is excluded for a named harness: it
// ships fragments by design.
//
// This is a wiring check, not a content check: it builds the expected text with
// the same fillTopic renderTopic calls, so it catches renderTopic dropping the
// fills or picking the wrong harness, never a wrong value inside them.
// TestRenderPlanningNamesQuestionTool owns what the values actually say.
//
// It also proves no harness is handed an unrendered placeholder, over the whole
// matrix rather than planning alone. Two things never reach the template: any
// topic but planning, and any appended fragment. Braces written into either ship
// to an agent verbatim, and that is what this catches. planning itself can't
// fail that way — a field planningFillValues doesn't have is an Execute error,
// so renderTopic returns an error instead of emitting the text.
func TestRenderTopicIsBasePlusFills(t *testing.T) {
	for _, topic := range prime.Topics {
		base, err := prime.FS.ReadFile(topic + ".md")
		require.NoError(t, err)
		for _, harness := range primeHarnesses {
			got, err := renderTopic(topic, harness)
			require.NoError(t, err)
			assert.NotContainsf(t, got, "{{",
				"topic %q left a placeholder unrendered for harness %q", topic, harness)
			if topic == "executing" && harness != "" {
				continue // executing has fragments for some harnesses
			}
			want := string(base)
			if topic == "planning" {
				want, err = fillTopic(topic, want, planningFills(harness))
				require.NoError(t, err)
			}
			assert.Equalf(t, want, got,
				"topic %q must render as its base for harness %q", topic, harness)
		}
	}
}

// proposalClauses are the four places the shaping loop makes a proposal, written
// as the whole clause with the tool left as a %s. Asserting the clauses — not
// just that the tool name appears somewhere — is what pins the rule: the tool
// has to be named AT every proposal point, and a check for the name alone passes
// a step rewritten to name no tool at all while the other three still do.
//
// Matched against whitespace-collapsed output so re-wrapping a paragraph doesn't
// break them. Rewording a proposal point is meant to fail here; update the clause
// deliberately rather than loosening the match.
var proposalClauses = []string{
	"one thing put to the human through %s, and the turn ends there.",
	"put it through %s, and the turn ends there.",
	"One fork, put through %s, and the turn ends there.",
	"one goal, put through %s, and the turn ends there.",
}

// collapseSpace rewrites every run of whitespace as one space, so an assertion
// about a sentence doesn't depend on where the source file wrapped it.
func collapseSpace(s string) string { return strings.Join(strings.Fields(s), " ") }

// TestRenderPlanningNamesQuestionTool pins what each harness's planning topic
// tells the agent to put a proposal through. The pacing rule is only as strong
// as the tool named where the proposal is made, so every proposal point has to
// name the harness's tool: `AskUserQuestion` on claude-code, the open-ended
// wording everywhere else. pi also gets told where a question tool would come
// from, and no harness may be handed an unsubstituted placeholder.
func TestRenderPlanningNamesQuestionTool(t *testing.T) {
	const neutral = "your harness's structured-question tool"
	const piNote = "On pi that tool comes from an extension"
	const fallback = "A session with no structured-question tool paces exactly the same"
	// pi's note continues the fallback paragraph, so it has to carry its own
	// leading space. Assert across the seam, or a dropped space renders
	// "without it.On pi" and every substring check still passes.
	const piSeam = "rule holds without it. " + piNote

	// render returns the collapsed output and asserts what holds on every
	// harness: the placeholder is gone, the no-tool fallback survives, and each
	// of the four proposal points names whatever tool this harness carries.
	render := func(harness, tool string) string {
		out, err := renderTopic("planning", harness)
		require.NoError(t, err)
		assert.NotContainsf(t, out, "{{",
			"planning left a placeholder unrendered for harness %q", harness)
		// The no-tool fallback is the negative case: it stays generic everywhere,
		// including on a harness that names a tool, because a context can lack the
		// tool its harness normally supplies.
		assert.Containsf(t, out, fallback,
			"harness %q must keep the no-tool fallback", harness)
		collapsed := collapseSpace(out)
		for _, clause := range proposalClauses {
			assert.Containsf(t, collapsed, fmt.Sprintf(clause, tool),
				"harness %q must name its tool at every proposal point", harness)
		}
		return collapsed
	}

	cc := render("claude-code", "the `AskUserQuestion` tool")
	assert.NotContains(t, cc, neutral,
		"every proposal point must name AskUserQuestion for claude-code")
	assert.NotContains(t, cc, piNote)

	pi := render("pi", neutral)
	assert.NotContains(t, pi, "AskUserQuestion")
	assert.Contains(t, pi, piSeam, "pi must be told where a question tool comes from")

	// Everything else, derived so a harness added to prime.Harnesses is covered
	// without touching this test.
	for _, harness := range primeHarnesses {
		if harness == "claude-code" || harness == "pi" {
			continue // asserted above
		}
		out := render(harness, neutral)
		assert.NotContainsf(t, out, "AskUserQuestion",
			"harness %q must not be told to call a tool nothing says it has", harness)
		assert.NotContainsf(t, out, piNote, "harness %q must not get pi's extension pointer", harness)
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

// TestPrimeNoTemplateControlFlow keeps branching and looping out of the embedded
// prime prose. A value substituted into a sentence — `{{.QuestionTool}}` in
// planning.md — is not the complexity worth guarding against: the sentence still
// reads straight through and only a noun phrase varies. Control flow is. Prose
// that forks inside the template can no longer be read as written, so knowing
// what any harness actually receives means rendering every combination, and
// prime is the one document that has to be reviewable as authored — it ships
// into other projects' harnesses as their whole procedure.
func TestPrimeNoTemplateControlFlow(t *testing.T) {
	controlFlow := regexp.MustCompile(`{{-?\s*(if|else|end|range|with|block|define|template)\b`)

	entries, err := prime.FS.ReadDir(".")
	require.NoError(t, err)
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".md") {
			continue
		}
		body, err := prime.FS.ReadFile(e.Name())
		require.NoError(t, err)
		assert.NotRegexpf(t, controlFlow, string(body),
			"%s branches or loops in the template — substitute a value instead", e.Name())
	}
}
