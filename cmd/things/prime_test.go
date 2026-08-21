package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/config"
	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/storage"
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
// topic that defines none. executing is excluded for a named harness: it ships
// fragments by design.
//
// This is a wiring check, not a content check: it builds the expected text with
// the same fillTopic renderTopic calls, so it catches renderTopic dropping the
// fills or picking the wrong harness, never a wrong value inside them.
// TestRenderPlanningNamesQuestionTool owns what the values actually say.
//
// It also proves no harness is handed an unrendered placeholder, over the whole
// matrix rather than one filled topic alone. Topics without inline values never
// reach the template, so braces written into one ship to an agent verbatim, and
// that is what this catches. Filled topics can't fail that way — an unknown field
// is an Execute error, so renderTopic returns an error instead of emitting the text.
func TestRenderTopicIsBasePlusFills(t *testing.T) {
	for _, topic := range prime.Topics {
		base, err := prime.FS.ReadFile(topic + ".md")
		require.NoError(t, err)
		for _, harness := range primeHarnesses {
			resolved := config.Resolved{}
			got, err := renderTopic(topic, harness, resolved)
			require.NoError(t, err)
			assert.NotContainsf(t, got, "{{",
				"topic %q left a placeholder unrendered for harness %q", topic, harness)
			if topic == "executing" && harness != "" {
				continue // executing has fragments for some harnesses
			}
			want := string(base)
			switch topic {
			case "planning":
				want, err = fillTopic(topic, want, planningFills(harness))
			case "implementing":
				want, err = fillTopic(topic, want, implementingFills(resolved.Hooks))
			case "executing":
				want, err = fillTopic(topic, want, executingFills(harness, resolved))
			}
			require.NoError(t, err)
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
		out, err := renderTopic("planning", harness, config.Resolved{})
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
		out, err := renderTopic("executing", harness, config.Resolved{})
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

// TestRenderExecutingModelsFromConfig couples the executing topic to config's
// per-key harness resolution. The harness override replaces only standard,
// while an explicit empty large value suppresses the global model and renders
// the session-model fallback.
func TestRenderExecutingModelsFromConfig(t *testing.T) {
	small := "global-small"
	standard := "global-standard"
	large := "global-large"
	piStandard := "pi-standard"
	empty := ""
	cfg := config.Config{
		Models: config.Models{
			Small:    &small,
			Standard: &standard,
			Large:    &large,
		},
		Harness: map[string]config.HarnessConfig{
			"pi": {
				Models: config.Models{
					Standard: &piStandard,
					Large:    &empty,
				},
			},
		},
	}
	path := filepath.Join(t.TempDir(), config.FileName)
	require.NoError(t, cfg.Save(path))

	resolved, err := loadPrimeConfig(path, "pi")
	require.NoError(t, err)
	out, err := renderTopic("executing", "pi", resolved)
	require.NoError(t, err)

	// All three tiers are put in front of the executor in one place, with the
	// policy for picking between them; an unset tier (pi emptied `large`) reads
	// as the session model rather than exposing the global it suppressed.
	assert.Contains(t, out, "- small: `global-small`\n- standard: `pi-standard`\n- large: session model\n")
	assert.Contains(t, collapseSpace(out), "standard by default; large for a genuinely hard unit; small only for work with no judgment in it")
	assert.Contains(t, out, "The model lever, if the installed spawn extension has one")
	assert.NotContains(t, out, "global-standard")
	assert.NotContains(t, out, "global-large")
}

// TestRenderExecutingWithoutModels pins the unconfigured render: the Models
// section collapses to one instruction — spawn on the session model — with no
// tier list, no picking policy, and no harness model-lever paragraph, so there
// is nothing for the executor to deliberate.
func TestRenderExecutingWithoutModels(t *testing.T) {
	for _, harness := range primeHarnesses {
		out, err := renderTopic("executing", harness, config.Resolved{})
		require.NoError(t, err)
		assert.Containsf(t, out, "Nothing is configured: spawn on your session model", "harness %q", harness)
		assert.NotContainsf(t, out, "- small:", "harness %q", harness)
		assert.NotContainsf(t, out, "standard by default", "harness %q", harness)
		assert.NotContainsf(t, out, "model lever", "harness %q", harness)
	}
	// One configured tier is enough to render the whole section: the other two
	// read as the session model, and the policy still names all three.
	large := "only-large"
	out, err := renderTopic("executing", "claude-code", config.Resolved{Models: config.Models{Large: &large}})
	require.NoError(t, err)
	assert.Contains(t, out, "- small: session model\n- standard: session model\n- large: `only-large`\n")
	assert.Contains(t, out, "standard by default")
	assert.Contains(t, out, "The model lever is the `Agent` tool's `model` parameter")
}

// TestRenderReviewHooksFromConfig couples each execution checkpoint to its resolved
// prompt. The harness overrides replace the global prompts at both firing sites.
func TestRenderReviewHooksFromConfig(t *testing.T) {
	globalTask := "run the global task review"
	globalRun := "run the global whole-diff review"
	piTask := "run the pi task review"
	piRun := "run the pi whole-diff review"
	cfg := config.Config{
		Hooks: config.Hooks{
			AfterTask: &globalTask,
			AfterRun:  &globalRun,
		},
		Harness: map[string]config.HarnessConfig{
			"pi": {
				Hooks: config.Hooks{
					AfterTask: &piTask,
					AfterRun:  &piRun,
				},
			},
		},
	}
	path := filepath.Join(t.TempDir(), config.FileName)
	require.NoError(t, cfg.Save(path))

	resolved, err := loadPrimeConfig(path, "pi")
	require.NoError(t, err)
	implementing, err := renderTopic("implementing", "pi", resolved)
	require.NoError(t, err)
	executing, err := renderTopic("executing", "pi", resolved)
	require.NoError(t, err)

	assert.Contains(t, implementing, "  5. AFTER TASK — then:\n\n"+
		"     <after_task_prompt>\n     "+piTask+"\n     </after_task_prompt>\n\n"+
		"     Address what it surfaces, then repeat VALIDATE and this step")
	assert.Contains(t, implementing, "with its `after_task` step satisfied")
	assert.NotContains(t, implementing, globalTask)
	assert.Contains(t, executing, "**Then `after_run`, once over the whole diff** — with multiple targets, not once per target:\n\n"+
		"<after_run_prompt>\n"+piRun+"\n</after_run_prompt>\n")
	assert.Contains(t, executing, "validate, then `after_task` — repeated until validation passes")
	assert.NotContains(t, executing, globalRun)
}

// TestRenderReviewHookFallbacks pins the unset render: an explicit empty override
// suppresses the global, and an unset hook renders nothing — the topic neither
// names the hook nor narrates its absence — while both validation gates stay.
func TestRenderReviewHookFallbacks(t *testing.T) {
	globalTask := "run the global task review"
	globalRun := "run the global whole-diff review"
	empty := ""
	resolved := (config.Config{
		Hooks: config.Hooks{
			AfterTask: &globalTask,
			AfterRun:  &globalRun,
		},
		Harness: map[string]config.HarnessConfig{
			"pi": {
				Hooks: config.Hooks{
					AfterTask: &empty,
					AfterRun:  &empty,
				},
			},
		},
	}).Resolve("pi")

	implementing, err := renderTopic("implementing", "pi", resolved)
	require.NoError(t, err)
	executing, err := renderTopic("executing", "pi", resolved)
	require.NoError(t, err)

	assert.Contains(t, implementing, "4. VALIDATE")
	assert.Contains(t, implementing, "The deliverable is a validated diff.")
	assert.NotContains(t, implementing, globalTask)
	assert.NotContains(t, implementing, "after_task")
	assert.Contains(t, executing, "**Then validate the whole diff.**")
	assert.Contains(t, executing, "**Last, walk every given target's own goals**")
	assert.NotContains(t, executing, globalRun)
	assert.NotContains(t, executing, "after_run")
	assert.NotContains(t, executing, "after_task")
}

// TestRenderHookPromptsVerbatim pins that a configured prompt reaches the agent as
// written — multi-line, unescaped — inside its named tags, indented into the
// implementing step list and flush in executing's Finish pass.
func TestRenderHookPromptsVerbatim(t *testing.T) {
	prompt := "Run `/code-review deep`.\n\nAddress \"every\" finding:\n  - blocking first"
	resolved := config.Resolved{Hooks: config.Hooks{AfterTask: &prompt, AfterRun: &prompt}}

	implementing, err := renderTopic("implementing", "pi", resolved)
	require.NoError(t, err)
	assert.Contains(t, implementing, "     <after_task_prompt>\n"+
		"     Run `/code-review deep`.\n"+
		"     \n"+
		"     Address \"every\" finding:\n"+
		"       - blocking first\n"+
		"     </after_task_prompt>\n")

	executing, err := renderTopic("executing", "pi", resolved)
	require.NoError(t, err)
	assert.Contains(t, executing, "\n<after_run_prompt>\n"+prompt+"\n</after_run_prompt>\n")
	assert.Equal(t, 1, strings.Count(executing, "<after_run_prompt>"))
}

func TestRenderExecutingPreservesHarnessAtEveryImplementerHandoff(t *testing.T) {
	base, err := prime.FS.ReadFile("executing.md")
	require.NoError(t, err)
	occurrences := strings.Count(string(base), "{{.ImplementingCommand}}")
	require.Positive(t, occurrences)

	command := regexp.MustCompile("`things prime implementing(?: --harness ([a-z-]+))?`")
	for _, harness := range prime.Harnesses {
		out, renderErr := renderTopic("executing", harness, config.Resolved{})
		require.NoError(t, renderErr)
		matches := command.FindAllStringSubmatch(out, -1)
		require.Lenf(t, matches, occurrences,
			"harness %q must tailor every implementing command occurrence", harness)
		for _, match := range matches {
			assert.Equalf(t, harness, match[1],
				"harness %q received a bare or differently tailored implementing command", harness)
		}
	}

	neutral, err := renderTopic("executing", "", config.Resolved{})
	require.NoError(t, err)
	matches := command.FindAllStringSubmatch(neutral, -1)
	require.Len(t, matches, occurrences)
	for _, match := range matches {
		assert.Empty(t, match[1], "the neutral topic must keep the bare implementing command")
	}
}

func TestLoadPrimeConfigRejectsUnsupportedHarnessOverride(t *testing.T) {
	cfg := config.Config{Harness: map[string]config.HarnessConfig{"p1": {}}}
	path := filepath.Join(t.TempDir(), config.FileName)
	require.NoError(t, cfg.Save(path))

	_, err := loadPrimeConfig(path, "pi")
	require.Error(t, err)
	assert.Contains(t, err.Error(), `unsupported harness override "p1"`)
	assert.Contains(t, err.Error(), strings.Join(prime.Harnesses, ", "))
}

func TestLoadPrimeConfigRejectsMultilineModelID(t *testing.T) {
	model := "vendor/model\nsecond-row"
	cfg := config.Config{Models: config.Models{Standard: &model}}
	path := filepath.Join(t.TempDir(), config.FileName)
	require.NoError(t, cfg.Save(path))

	_, err := loadPrimeConfig(path, "pi")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "model IDs must fit on one line")
}

// TestExecutingRunWideFinalizationContract pins the core of the feature: the
// end-of-run review fires ONCE for the whole run, over the combined diff of every
// given target, whatever their shape — never once per plan-target as the topic did
// before hooks. It also pins Finish's gate order, since a fix after the goal stamps
// would void them.
func TestExecutingRunWideFinalizationContract(t *testing.T) {
	prompt := "review the combined diff"
	out, err := renderTopic(
		"executing",
		"pi",
		config.Resolved{Hooks: config.Hooks{AfterRun: &prompt}},
	)
	require.NoError(t, err)
	collapsed := collapseSpace(out)

	for _, marker := range []string{
		"Finish runs ONCE, after the drive loop drains, over the combined diff of every given",
		"It does not run per target",
		"once over the whole diff** — with multiple targets, not once per target",
		"you run final validation and `after_run` ONCE over the whole diff",
		"A task target carries no goals, so it has nothing to walk; it still reached this pass",
	} {
		assert.Contains(t, collapsed, marker)
	}

	commit := strings.Index(out, "**First, commit the settled artifact")
	validation := strings.Index(out, "**Then validate the whole diff.**")
	hook := strings.Index(out, "**Then `after_run`, once over the whole diff**")
	goals := strings.Index(out, "**Last, walk every given target's own goals**")
	for _, index := range []int{commit, validation, hook, goals} {
		require.NotEqual(t, -1, index)
	}
	assert.Less(t, commit, validation)
	assert.Less(t, validation, hook)
	assert.Less(t, hook, goals)
}

func TestPrimeTopicsResolveStorageOnlyForExecutionConfig(t *testing.T) {
	devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	require.NoError(t, err)
	defer devNull.Close()
	stdout := os.Stdout
	os.Stdout = devNull
	defer func() { os.Stdout = stdout }()

	for _, topic := range prime.Topics {
		t.Run(topic, func(t *testing.T) {
			calls := 0
			resolver := storeResolver(func() (storage.Resolved, error) {
				calls++
				return storage.FromDBPath(filepath.Join(t.TempDir(), "things.db")), nil
			})

			err := (&PrimeCmd{Topic: topic}).Run(resolver)
			require.NoError(t, err)
			want := 0
			if topic == "implementing" || topic == "executing" {
				want = 1
			}
			assert.Equalf(t, want, calls, "topic %q storage resolution", topic)
		})
	}
}

// TestExecutingClosesMembersAndResumes couples the execution guide to the frontier
// it describes. L is reviewable but still nonterminal: it blocks M, leaves
// ready(plan) empty, and must be landed before M becomes ready. Under the drive
// loop the executor closes each verified non-target member itself, so landing L
// is what resumes the drive at M; the guide must not pause each leaf for a human.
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

	out, err := renderTopic("executing", "", config.Resolved{})
	require.NoError(t, err)
	assert.Contains(t, out, "Empty frontier — complete or stuck")
	assert.Contains(t, out, "every non-target member auto-lands")
	assert.Contains(t, out, "the executor closes verified work")
	assert.Contains(t, out, "resumes with the original target")
}

// TestExecutingDefersReadyPlanTargetToRunFinalization couples executing.md's
// deferral route to the frontier. Once a plan's last child lands, the target
// surfaces in ready. The executor claims it and defers its disposition to the
// run-wide Finish pass instead of closing it early; that claim removes it from
// later ready reads while the combined frontier drains.
func TestExecutingDefersReadyPlanTargetToRunFinalization(t *testing.T) {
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
	// back — the plan surfaces as ready, where the executor can claim and defer it.
	got, err := db.GetThing(conn, target.ID)
	require.NoError(t, err)
	assert.Equal(t, db.FrontierReady, got.Frontier,
		"children terminal and own goal approved-but-unachieved is the state finalization defers from")
	assert.Equal(t, "approved", got.Goals[0].State,
		"the child landing must not move the target's own goal — only a later stamp does that")

	ready, err = db.ListReady(conn, db.ListReadyParams{Targets: []string{target.ID}})
	require.NoError(t, err)
	require.Len(t, ready, 1)
	assert.Equal(t, target.ID, ready[0].ID, "the prepared plan target is what the loop defers next")

	out, err := renderTopic("executing", "", config.Resolved{})
	require.NoError(t, err)
	assert.Contains(t, out, "DEFER its disposition to the Finish pass")
	assert.Contains(t, out, "Finish runs ONCE, after the drive loop drains")
	assert.Contains(t, out, "**Last, walk every given target's own goals**")
}
