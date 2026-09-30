package main

import (
	"context"
	"encoding/json"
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

// TestPrimeTopicsConsistent couples the three independent copies of the MCP
// topic set — prime.Topics, the embedded base <topic>.md files in prime/, and
// the index line in header.md — so adding or renaming a topic without updating
// all three fails here instead of rotting silently (a prime.Topics name with no
// backing file that only errors at runtime, or a topic missing from the index).
// TestPrimeCLITopicsConsistent does the same for the CLI's frozen copy.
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
	// <topic>.<harness>.md must name a known topic. header.md is the overview
	// and surface.mcp.md the MCP sections, not topics. The CLI's copy in cli/
	// is a separate embed, not in prime.FS.
	entries, err := prime.FS.ReadDir(".")
	require.NoError(t, err)
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".md") || name == "header.md" || name == "surface.mcp.md" {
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

// TestPrimeReferenceNamesEveryFrontierReason pins the reference topic's
// frontier_reasons enumeration to the vocabulary the derivation actually
// emits. Migration 040 shipped `ancestor_unapproved` and `no_goals` while prime
// went on listing five reasons, so a primed agent reading a blocked thing met a
// reason the documentation never mentioned. There's no way to explain a
// `blocked` frontier from prime alone if prime doesn't name the reason, and
// prime is installed into other projects' harnesses where this doc is all an
// agent has.
func TestPrimeReferenceNamesEveryFrontierReason(t *testing.T) {
	reference, err := prime.FS.ReadFile("reference.md")
	require.NoError(t, err)
	for _, reason := range db.FrontierReasonTypes() {
		assert.Containsf(t, string(reference), string(reason),
			"frontier reason %q is emitted by the derivation but never named in prime/reference.md", reason)
	}
}

// TestRenderTopicIsBasePlusFills guards that renderTopic adds nothing beyond the
// base <topic>.md, the MCP footer, and the values that topic substitutes
// into its own sentences. A topic with no fragment for a given harness —
// including the harness-neutral empty one — must render as that filled base
// plus footer, so the fragment mechanism can't perturb a topic that defines no
// fragment, and substitution can't leak into a topic that defines none.
// executing is excluded for a named harness: it ships fragments by design.
//
// This is a wiring check, not a content check: it builds the expected text with
// the same fillTopic renderTopic calls, so it catches renderTopic dropping the
// fills, the footer, or picking the wrong harness, never a wrong
// value inside them. TestRenderPlanningNamesQuestionTool owns what the values
// actually say.
//
// It also proves no harness is handed an unrendered placeholder, over the
// whole matrix rather than one filled topic alone.
func TestRenderTopicIsBasePlusFills(t *testing.T) {
	for _, topic := range prime.Topics {
		base, err := prime.FS.ReadFile(topic + ".md")
		require.NoError(t, err)
		for _, harness := range primeHarnesses {
			resolved := config.Resolved{}
			got, err := renderTopic(topic, harness, resolved)
			require.NoError(t, err)
			assert.NotContainsf(t, got, "{{",
				"topic %q left a placeholder unrendered for %q", topic, harness)
			if topic == "executing" && harness != "" {
				continue // executing has fragments for some harnesses
			}
			want := string(base)
			if topic != "operating" {
				want += `{{template "footer" .}}`
			}
			var fills any
			switch topic {
			case "planning":
				fills = planningFills(harness)
			case "implementing":
				fills = implementingFills(resolved.Hooks)
			case "executing":
				fills = executingFills(resolved)
			}
			want, err = fillTopic(topic, want, fills)
			require.NoError(t, err)
			assert.Equalf(t, want, got,
				"topic %q must render as its base plus footer for %q", topic, harness)
		}
	}
}

// TestPrimeMCPSectionsDefined pins surface.mcp.md to the sections the header
// and topics call, so a missing one fails here rather than when that render
// runs.
func TestPrimeMCPSectionsDefined(t *testing.T) {
	body, err := prime.FS.ReadFile("surface.mcp.md")
	require.NoError(t, err)
	for _, section := range []string{"commands", "calls", "claims", "projects", "footer"} {
		assert.Containsf(t, string(body), `{{define "`+section+`"}}`,
			"surface.mcp.md does not define section %q", section)
	}
}

// TestPrimeMCPRenderingNamesNoCLIInput proves the MCP rendering of the header,
// the instructions, and every topic, across harnesses and with values set and
// unset, carries none of the CLI's input syntax: no --body, no @file refs, no
// flags, no `things <command>` invocations. MCP tools take JSON arguments and
// have no file refs. operating is exempt from the flag and command checks: it
// documents CLI-only commands (backup, scope) with no MCP tool.
func TestPrimeMCPRenderingNamesNoCLIInput(t *testing.T) {
	flag := regexp.MustCompile("--[a-z]")
	command := regexp.MustCompile("`things [a-z]")
	check := func(name, text string, strict bool) {
		for _, forbidden := range []string{"--body", "@file", "@path", "@-"} {
			assert.NotContainsf(t, text, forbidden, "MCP %s names %q", name, forbidden)
		}
		if strict {
			assert.NotRegexpf(t, flag, text, "MCP %s names a CLI flag", name)
			assert.NotRegexpf(t, command, text, "MCP %s names a CLI command", name)
		}
	}

	for _, harness := range primeHarnesses {
		header, err := renderHeader(harness)
		require.NoError(t, err)
		check("header/"+harness, header, true)
		instructions, err := renderMCPInstructions(harness, mcpPrimeContext{Owner: "md", Project: "things", Agent: "claude-code/2.1.284"})
		require.NoError(t, err)
		check("instructions/"+harness, instructions, true)
	}

	prompt := "run the review"
	model := "some-model"
	configured := config.Resolved{
		Models: config.Models{Standard: &model},
		Hooks:  config.Hooks{AfterTask: &prompt, AfterRun: &prompt},
	}
	for _, topic := range prime.Topics {
		for _, harness := range primeHarnesses {
			for _, resolved := range []config.Resolved{{}, configured} {
				out, err := renderTopic(topic, harness, resolved)
				require.NoError(t, err)
				check(topic+"/"+harness, out, topic != "operating")
			}
		}
	}
}

// TestRenderMCPInstructions pins the MCP instructions' shape: the MCP header,
// then a context block naming owner, project, and agent, with no session or
// cwd/git lines, which describe the CLI's process and not an MCP client.
func TestRenderMCPInstructions(t *testing.T) {
	header, err := renderHeader("claude-code")
	require.NoError(t, err)
	out, err := renderMCPInstructions("claude-code", mcpPrimeContext{Owner: "md", Project: "things", Agent: "claude-code/2.1.284"})
	require.NoError(t, err)

	assert.True(t, strings.HasPrefix(out, header), "instructions start with the MCP header")
	block := strings.TrimPrefix(out, header)
	assert.Equal(t, "\n## Current context\n\n"+
		"  owner:   md\n"+
		"  project: things\n"+
		"  agent:   claude-code/2.1.284\n", block)

	empty, err := renderMCPInstructions("claude-code", mcpPrimeContext{})
	require.NoError(t, err)
	assert.Contains(t, empty, "  agent:   -\n", "a missing value renders as a dash")
}

// TestPrimeMCPClaimsByToken pins who holds a claim over MCP: the token claim
// returns and release accepts, not a session, which MCP doesn't have.
func TestPrimeMCPClaimsByToken(t *testing.T) {
	mcp, err := renderHeader("claude-code")
	require.NoError(t, err)

	assert.Contains(t, mcp, "`token`")
	assert.NotContains(t, mcp, "session")
}

const (
	executingDriveHeading         = "## Drive loop"
	executingEmptyHeading         = "## Empty frontier"
	executingEndPassHeading       = "## End pass"
	executingChecksStep           = "### Checks"
	executingAfterRunStep         = "### after_run"
	executingGoalVerificationStep = "### Goal verification"
)

// TestRenderPlanningNamesQuestionTool pins the planning template values without
// coupling the test to procedure sentences. Questions about unresolved decisions
// use the harness-specific tool, pi gets its extension note, and no harness is
// handed an unsubstituted placeholder.
func TestRenderPlanningNamesQuestionTool(t *testing.T) {
	const neutral = "your harness's structured-question tool"
	const piNote = "On pi that tool comes from an extension"

	base, err := prime.FS.ReadFile("planning.md")
	require.NoError(t, err)
	proposalCount := strings.Count(string(base), "{{.QuestionTool}}")
	require.Positive(t, proposalCount)

	render := func(harness, tool string) string {
		out, err := renderTopic("planning", harness, config.Resolved{})
		require.NoError(t, err)
		assert.NotContainsf(t, out, "{{",
			"planning left a placeholder unrendered for harness %q", harness)
		assert.Equalf(t, proposalCount, strings.Count(out, tool),
			"harness %q must fill every question-tool placeholder", harness)
		return out
	}

	cc := render("claude-code", "the `AskUserQuestion` tool")
	assert.NotContains(t, cc, neutral)
	assert.NotContains(t, cc, piNote)

	pi := render("pi", neutral)
	assert.NotContains(t, pi, "AskUserQuestion")
	assert.Contains(t, pi, piNote)

	for _, harness := range primeHarnesses {
		if harness == "claude-code" || harness == "pi" {
			continue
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

	out := render("")
	assert.NotContains(t, out, piMarker, "neutral variant must omit the Pi section")
	assert.NotContains(t, out, ccMarker, "neutral variant must omit the Workflow note")
}

func writePrimeConfigFixture(t *testing.T, cfg config.Config) string {
	t.Helper()
	data, err := json.Marshal(cfg)
	require.NoError(t, err)
	path := filepath.Join(t.TempDir(), config.FileName)
	require.NoError(t, os.WriteFile(path, data, 0o600))
	return path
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
	path := writePrimeConfigFixture(t, cfg)

	resolved, err := loadPrimeConfig(path, "pi")
	require.NoError(t, err)
	out, err := renderTopic("executing", "pi", resolved)
	require.NoError(t, err)

	// All three resolved values render together; an unset tier (pi emptied
	// `large`) reads as the session model instead of exposing the suppressed
	// global value.
	assert.Contains(t, out, "- small: `global-small`\n- standard: `pi-standard`\n- large: session model\n")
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
	}
	// One configured tier is enough to render the whole section: the other two
	// read as the session model, and the policy still names all three.
	large := "only-large"
	out, err := renderTopic("executing", "claude-code", config.Resolved{Models: config.Models{Large: &large}})
	require.NoError(t, err)
	assert.Contains(t, out, "- small: session model\n- standard: session model\n- large: `only-large`\n")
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
	path := writePrimeConfigFixture(t, cfg)

	resolved, err := loadPrimeConfig(path, "pi")
	require.NoError(t, err)
	implementing, err := renderTopic("implementing", "pi", resolved)
	require.NoError(t, err)
	executing, err := renderTopic("executing", "pi", resolved)
	require.NoError(t, err)

	assert.Contains(t, implementing, "<after_task_prompt>\n     "+piTask+"\n     </after_task_prompt>")
	assert.NotContains(t, implementing, globalTask)
	assert.Contains(t, executing, executingAfterRunStep)
	assert.Contains(t, executing, "<after_run_prompt>\n"+piRun+"\n</after_run_prompt>")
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

	assert.NotContains(t, implementing, globalTask)
	assert.NotContains(t, implementing, "after_task")
	assert.Contains(t, executing, executingChecksStep)
	assert.Contains(t, executing, executingGoalVerificationStep)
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

// TestRenderExecutingNamesPrimeToolAtEveryImplementerHandoff pins the
// executor's handoff over MCP: the server reads the harness from clientInfo, so
// every handoff names the prime tool's topic and no CLI command. The CLI's
// harness-carrying command is pinned by TestPrimeCLIMatchesMain.
func TestRenderExecutingNamesPrimeToolAtEveryImplementerHandoff(t *testing.T) {
	base, err := prime.FS.ReadFile("executing.md")
	require.NoError(t, err)
	occurrences := strings.Count(string(base), "{{.ImplementingCommand}}")
	require.Positive(t, occurrences)

	for _, harness := range primeHarnesses {
		out, err := renderTopic("executing", harness, config.Resolved{})
		require.NoError(t, err)
		assert.NotContainsf(t, out, "things prime", "harness %q got a CLI implementing command", harness)
		assert.Equalf(t, occurrences, strings.Count(out, "the `implementing` topic from the `prime` tool"),
			"harness %q must name the prime tool at every handoff", harness)
	}
}

func TestLoadPrimeConfigRejectsUnsupportedHarnessOverride(t *testing.T) {
	cfg := config.Config{Harness: map[string]config.HarnessConfig{"p1": {}}}
	path := writePrimeConfigFixture(t, cfg)

	_, err := loadPrimeConfig(path, "pi")
	require.Error(t, err)
	assert.Contains(t, err.Error(), `unsupported harness override "p1"`)
	assert.Contains(t, err.Error(), strings.Join(prime.Harnesses, ", "))
}

func TestLoadPrimeConfigRejectsMultilineModelID(t *testing.T) {
	model := "vendor/model\nsecond-row"
	cfg := config.Config{Models: config.Models{Standard: &model}}
	path := writePrimeConfigFixture(t, cfg)

	_, err := loadPrimeConfig(path, "pi")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "model IDs must fit on one line")
}

// TestExecutingStructure pins the executing topic's sections and end-pass order
// without coupling tests to procedure sentences.
func TestExecutingStructure(t *testing.T) {
	prompt := "review the combined diff"
	out, err := renderTopic(
		"executing",
		"pi",
		config.Resolved{Hooks: config.Hooks{AfterRun: &prompt}},
	)
	require.NoError(t, err)

	for _, heading := range []string{
		executingDriveHeading,
		executingEmptyHeading,
		executingEndPassHeading,
	} {
		assert.Contains(t, out, heading)
	}

	checks := strings.Index(out, executingChecksStep)
	hook := strings.Index(out, executingAfterRunStep)
	goals := strings.Index(out, executingGoalVerificationStep)
	for _, index := range []int{checks, hook, goals} {
		require.NotEqual(t, -1, index)
	}
	assert.Less(t, checks, hook)
	assert.Less(t, hook, goals)
}

func TestPrimeTopicsResolveStorageOnlyForExecutionConfig(t *testing.T) {
	devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	require.NoError(t, err)
	defer devNull.Close()
	stdout := os.Stdout
	os.Stdout = devNull
	defer func() { os.Stdout = stdout }()

	for _, topic := range prime.CLITopics {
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

// TestClosingReviewableMemberUnblocksNext proves the frontier transition used by
// execution: L is reviewable but still blocks M until L closes.
func TestClosingReviewableMemberUnblocksNext(t *testing.T) {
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

}

// TestPlanBecomesReadyAfterLastChildCloses proves the frontier transition used
// by execution: once the last child closes, the plan itself becomes ready.
func TestPlanBecomesReadyAfterLastChildCloses(t *testing.T) {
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

	// The child keeps the target out of `ready` until it lands.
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

}
