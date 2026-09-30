package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"slices"
	"sort"
	"strings"
	"text/template"

	"github.com/michaeldwan/things/internal/config"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/michaeldwan/things/prime"
)

type PrimeCmd struct {
	Topic   string `arg:"" optional:"" help:"Procedure topic to print. Omit for the model + context."`
	Harness string `help:"Harness to tailor harness-aware topics for: claude-code or pi. Omit for the harness-neutral variant."`
}

// primeHarnesses is the accepted set for --harness: prime.Harnesses (the named
// harnesses) plus the empty string for the harness-neutral default. Derived from
// the single vocabulary so it can't drift from what the skill generator emits.
// Validated in Run (not via Kong's enum) so an unknown value returns the same
// JSON ValidationError shape as an unknown topic.
var primeHarnesses = append([]string{""}, prime.Harnesses...)

func (c *PrimeCmd) Run(resolveStore storeResolver) error {
	if !slices.Contains(primeHarnesses, c.Harness) {
		return &thingserr.ValidationError{
			Field:   "harness",
			Message: fmt.Sprintf("unknown harness %q (known: %s)", c.Harness, strings.Join(prime.Harnesses, ", ")),
		}
	}
	if c.Topic != "" {
		if err := validateTopic(c.Topic, prime.CLITopics); err != nil {
			return err
		}
		resolved := config.Resolved{}
		if topicRendersConfig(c.Topic) {
			store, err := resolveStore()
			if err != nil {
				return err
			}
			resolved, err = loadPrimeConfig(store.ConfigPath(), c.Harness)
			if err != nil {
				return err
			}
		}
		rendered, err := renderCLITopic(c.Topic, c.Harness, resolved)
		if err != nil {
			return err
		}
		fmt.Print(rendered)
		return nil
	}

	header, err := renderCLIHeader()
	if err != nil {
		return err
	}
	fmt.Print(header)
	props := provenance.Location(provenance.Env{})
	fmt.Println()
	fmt.Println("## Current context")
	fmt.Println()
	fmt.Printf("  project:    %s\n", resolvedProjectLine())
	fmt.Printf("  cwd:        %s\n", strOrDash(props["cwd"]))
	fmt.Printf("  git_remote: %s\n", strOrDash(props["git_remote"]))
	fmt.Printf("  worktree:   %s\n", strOrDash(props["worktree"]))
	// Actor and session are first-class identity columns, not properties, so read
	// them from provenance directly. Session is blank for a human-shaped write.
	fmt.Printf("  actor:      %s\n", orDash(provenance.CurrentActor()))
	fmt.Printf("  session:    %s\n", orDash(provenance.CurrentSession()))
	return nil
}

// validateTopic refuses a topic outside topics, naming the ones in it: the
// CLI serves prime.CLITopics, MCP prime.Topics.
func validateTopic(topic string, topics []string) error {
	if slices.Contains(topics, topic) {
		return nil
	}
	return &thingserr.ValidationError{
		Field:   "topic",
		Message: fmt.Sprintf("no procedure topic %q (known: %s)", topic, strings.Join(topics, ", ")),
	}
}

// topicRendersConfig reports whether topic renders values from config.json.
// Only these topics read it, so every other topic renders without a store or
// a valid config.
func topicRendersConfig(topic string) bool {
	return topic == "implementing" || topic == "executing"
}

// renderHeader renders the MCP overview for harness: header.md with the
// tools, claims, and project sections from surface.mcp.md.
// renderMCPInstructions adds the context block after it. The CLI prints its
// frozen copy instead (renderCLIHeader).
func renderHeader(harness string) (string, error) {
	body, err := prime.FS.ReadFile("header.md")
	if err != nil {
		return "", fmt.Errorf("read embedded header: %w", err)
	}
	return fillTopic("header", string(body), headerFills(harness))
}

// headerFillValues are the per-harness values the MCP header renders.
type headerFillValues struct {
	// Skills is whether a human starts the execute, planning, and triage
	// procedures with the harness's things skills rather than as MCP prompts.
	// pi has no MCP prompt support, so its procedures start from the skills
	// its things extension registers.
	Skills bool
}

func headerFills(harness string) headerFillValues {
	return headerFillValues{Skills: harness == "pi"}
}

// mcpPrimeContext is what the MCP instructions' context block names. MCP has
// no session and no cwd or git repo of the client's, so the block names the
// owner and project the connection's URL routes to and the agent from the
// request's clientInfo.
type mcpPrimeContext struct {
	Owner   string
	Project string
	Agent   string
}

// mcpInstructionsLimit is the most instructions Claude Code passes to the
// model: it keeps the first 2,048 characters of a server's instructions
// (CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH) and marks the cut with
// "[truncated]". The MCP header is written to fit within it, context block
// included, and leaves the detail to the reference topic.
const mcpInstructionsLimit = 2048

// renderMCPInstructions renders the instructions an MCP server/discover
// result carries for harness: the header, then a context block naming owner,
// project, and agent in place of the CLI's cwd/git/session block.
func renderMCPInstructions(harness string, ctx mcpPrimeContext) (string, error) {
	header, err := renderHeader(harness)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString(header)
	b.WriteString("\n## Current context\n\n")
	fmt.Fprintf(&b, "  owner:   %s\n", orDash(ctx.Owner))
	fmt.Fprintf(&b, "  project: %s\n", orDash(ctx.Project))
	fmt.Fprintf(&b, "  agent:   %s\n", orDash(ctx.Agent))
	return b.String(), nil
}

// planningFillValues are the per-harness values the planning topic substitutes
// into its own sentences. Substitution puts a harness-specific detail where the
// prose needs it — beside the instruction it qualifies — which a fragment
// appended below the whole topic can't do. These field names are planning's
// own; other topics with inline values use their own fill types.
type planningFillValues struct {
	// QuestionTool names what a proposal is put through, at each point the prose
	// makes a proposal. Only claude-code has a tool that can be named outright.
	QuestionTool string
	// QuestionToolNote adds a sentence about where a question tool comes from on
	// this harness, continuing the paragraph that covers having none — so a
	// non-empty value carries its own leading space and its own line wrap. Empty
	// for harnesses with nothing to add.
	QuestionToolNote string
}

// planningFills chooses how the planning topic names the tool a proposal is put
// through. The neutral value is deliberately open-ended: it tells the agent to
// use a question tool without claiming which one exists, because a session's
// tools aren't something this text can inspect. pi keeps that neutral wording
// and adds where the tool would come from — a pi session's tools depend on the
// extensions it loads, so the agent can look for itself.
func planningFills(harness string) planningFillValues {
	fills := planningFillValues{QuestionTool: "your harness's structured-question tool"}
	switch harness {
	case "claude-code":
		fills.QuestionTool = "the `AskUserQuestion` tool"
	case "pi":
		fills.QuestionToolNote = " On pi that tool comes from an extension, so what this session has\n" +
			"depends on which ones it loaded — look before you assume you have none."
	}
	return fills
}

// implementingFillValues are the resolved config values the implementing topic
// renders. The topic branches on them with {{if}}: a configured value renders
// the concrete instruction where it applies, an unset one renders nothing — the
// prose never tells the agent to check whether something is configured.
type implementingFillValues struct {
	// AfterTask is the rendered `after_task` prompt block, indented to sit inside
	// the numbered step list; empty when no prompt is configured.
	AfterTask string
}

func implementingFills(hooks config.Hooks) implementingFillValues {
	return implementingFillValues{AfterTask: renderPrompt("after_task", hooks.AfterTask, "     ")}
}

// executingFillValues are the resolved config values the executing topic (and its
// harness fragments) render, on the same terms as implementingFillValues.
type executingFillValues struct {
	// SmallModel, StandardModel, and LargeModel are the resolved model ids in
	// backticks; empty when the tier is unset, which the topic renders as the
	// session model.
	SmallModel    string
	StandardModel string
	LargeModel    string
	// AnyModel is whether any tier is configured; with none, the topic's model
	// section collapses to "spawn on your session model".
	AnyModel bool
	// AfterTask is whether the implementer has an after_task step, so the
	// executor's description of the implementer's handback matches.
	AfterTask bool
	// AfterRun is the rendered `after_run` prompt block; empty when unset.
	AfterRun string
	// ImplementingCommand is how the executor tells an implementer to load
	// the implementing topic.
	ImplementingCommand string
}

// executingFills resolves the executing topic's values. Over MCP the server
// reads the harness from the caller's clientInfo, so the topic name is all an
// implementer passes; renderCLITopic replaces ImplementingCommand with the
// CLI's command.
func executingFills(resolved config.Resolved) executingFillValues {
	fills := executingFillValues{
		SmallModel:          renderModel(resolved.Models.Small),
		StandardModel:       renderModel(resolved.Models.Standard),
		LargeModel:          renderModel(resolved.Models.Large),
		AfterTask:           isSet(resolved.Hooks.AfterTask),
		AfterRun:            renderPrompt("after_run", resolved.Hooks.AfterRun, ""),
		ImplementingCommand: "the `implementing` topic from the `prime` tool",
	}
	fills.AnyModel = fills.SmallModel != "" || fills.StandardModel != "" || fills.LargeModel != ""
	return fills
}

func isSet(value *string) bool { return value != nil && *value != "" }

// renderPrompt wraps a configured hook prompt, verbatim, in a named tag pair so
// the procedure around it reads where the prompt ends. Every line after the
// first is prefixed with indent, so the block can sit inside a list item.
// Returns "" for an unset prompt, which the topic's {{if}} reads as "no hook".
func renderPrompt(name string, prompt *string, indent string) string {
	if !isSet(prompt) {
		return ""
	}
	body := strings.ReplaceAll(*prompt, "\n", "\n"+indent)
	return fmt.Sprintf("%s<%s_prompt>\n%s%s\n%s</%s_prompt>", indent, name, indent, body, indent, name)
}

// renderModel renders a configured model id in backticks; "" when unset.
func renderModel(model *string) string {
	if !isSet(model) {
		return ""
	}
	return "`" + *model + "`"
}

func loadPrimeConfig(path, harness string) (config.Resolved, error) {
	cfg, err := config.Load(path)
	if errors.Is(err, config.ErrNotFound) {
		return (config.Config{}).Resolve(harness), nil
	}
	if err != nil {
		return config.Resolved{}, fmt.Errorf("load prime config: %w", err)
	}
	if err := validatePrimeConfig(cfg); err != nil {
		return config.Resolved{}, err
	}
	return cfg.Resolve(harness), nil
}

func validatePrimeConfig(cfg *config.Config) error {
	unsupported := make([]string, 0)
	for harness := range cfg.Harness {
		if !slices.Contains(prime.Harnesses, harness) {
			unsupported = append(unsupported, harness)
		}
	}
	if len(unsupported) > 0 {
		sort.Strings(unsupported)
		return &thingserr.ValidationError{
			Field: "config.harness",
			Message: fmt.Sprintf(
				"unsupported harness override %q (known: %s)",
				unsupported[0],
				strings.Join(prime.Harnesses, ", "),
			),
		}
	}

	type modelValue struct {
		field string
		value *string
	}
	models := []modelValue{
		{field: "models.small", value: cfg.Models.Small},
		{field: "models.standard", value: cfg.Models.Standard},
		{field: "models.large", value: cfg.Models.Large},
	}
	for harness, override := range cfg.Harness {
		models = append(models,
			modelValue{field: "harness." + harness + ".models.small", value: override.Models.Small},
			modelValue{field: "harness." + harness + ".models.standard", value: override.Models.Standard},
			modelValue{field: "harness." + harness + ".models.large", value: override.Models.Large},
		)
	}
	for _, model := range models {
		if model.value != nil && strings.ContainsAny(*model.value, "\r\n") {
			return &thingserr.ValidationError{
				Field:   "config." + model.field,
				Message: "model IDs must fit on one line",
			}
		}
	}
	return nil
}

// renderTopic assembles a topic of the MCP text for harness: the base
// <topic>.md, then the optional <topic>.<harness>.md fragment if one exists,
// then the footer from surface.mcp.md saying how to call the operations the
// topic names, with the topic's resolved values filled into the whole. The
// fragment and footer carry their own leading blank line, so concatenation
// reproduces the section spacing. Filling after concatenation lets a fragment
// branch on the same values as its base.
//
// The MCP server renders every topic through it, with the harness it reads
// from clientInfo and the values resolved from its config.json. `things prime
// <topic>` renders the frozen CLI copy instead (renderCLITopic).
func renderTopic(topic, harness string, resolved config.Resolved) (string, error) {
	base, err := prime.FS.ReadFile(topic + ".md")
	if err != nil {
		return "", fmt.Errorf("read embedded topic %q: %w", topic, err)
	}
	body := string(base)
	if harness != "" {
		fragment, err := prime.FS.ReadFile(topic + "." + harness + ".md")
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", fmt.Errorf("read embedded fragment %q: %w", topic+"."+harness+".md", err)
		}
		body += string(fragment)
	}
	// operating documents CLI-only commands (backup, scope) written out in
	// full, so it names no operation for a footer to explain.
	if topic != "operating" {
		body += `{{template "footer" .}}`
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
	return fillTopic(topic, body, fills)
}

// fillTopic renders MCP prose: the sections from surface.mcp.md, and the
// topic's resolved values. text/template, not html/template: the output is
// plain text an agent reads, and escaping would mangle it. Topics branch with
// {{if}} on whether a value is set, so a configured value renders its concrete
// instruction and an unset one renders nothing; read the topic rendered both
// ways, not the template, to review it.
func fillTopic(topic, body string, fills any) (string, error) {
	sections, err := prime.FS.ReadFile("surface.mcp.md")
	if err != nil {
		return "", fmt.Errorf("read embedded surface.mcp.md: %w", err)
	}
	tmpl, err := template.New(topic).Option("missingkey=error").Parse(body)
	if err != nil {
		return "", fmt.Errorf("parse embedded topic %q: %w", topic, err)
	}
	if _, err := tmpl.New("surface.mcp").Parse(string(sections)); err != nil {
		return "", fmt.Errorf("parse embedded surface.mcp.md: %w", err)
	}
	var out strings.Builder
	if err := tmpl.ExecuteTemplate(&out, topic, fills); err != nil {
		return "", fmt.Errorf("render embedded topic %q: %w", topic, err)
	}
	return out.String(), nil
}

// resolvedProjectLine renders the active scope boundary for the prime context
// block. A resolved set can hold more than one scope (config name and git
// remote unioned), so it lists the typed scope ids comma-separated rather than
// collapsing to one winner. An unresolved boundary is the loud-failure hint, so
// the agent knows queries will error until a scope is configured.
func resolvedProjectLine() string {
	r, err := project.Resolve(project.Env{})
	if err != nil {
		return "UNRESOLVED — set THINGS_PROJECT, add a .things.toml, or run in a repo with an origin remote"
	}
	return strings.Join(r.IDs(), ", ")
}

func strOrDash(raw json.RawMessage) string {
	if len(raw) == 0 {
		return "-"
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil || s == "" {
		return "-"
	}
	return s
}

// orDash renders a plain string, or "-" when it is empty. The string twin of
// strOrDash, for provenance values read directly (actor/session) rather than from
// the property bag.
func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}
