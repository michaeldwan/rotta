package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"slices"
	"strings"
	"text/template"

	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/michaeldwan/things/prime"
)

type PrimeCmd struct {
	Topic   string `arg:"" optional:"" help:"Procedure topic to print. Omit for the model + context."`
	Harness string `help:"Harness to tailor harness-aware topics for: claude-code, opencode, pi, or codex. Omit for the harness-neutral variant."`
}

// primeHarnesses is the accepted set for --harness: prime.Harnesses (the named
// harnesses) plus the empty string for the harness-neutral default. Derived from
// the single vocabulary so it can't drift from what the skill generator emits.
// Validated in Run (not via Kong's enum) so an unknown value returns the same
// JSON ValidationError shape as an unknown topic.
var primeHarnesses = append([]string{""}, prime.Harnesses...)

func (c *PrimeCmd) Run() error {
	if !slices.Contains(primeHarnesses, c.Harness) {
		return &thingserr.ValidationError{
			Field:   "harness",
			Message: fmt.Sprintf("unknown harness %q (known: %s)", c.Harness, strings.Join(prime.Harnesses, ", ")),
		}
	}
	if c.Topic != "" {
		if !slices.Contains(prime.Topics, c.Topic) {
			return &thingserr.ValidationError{
				Field:   "topic",
				Message: fmt.Sprintf("no procedure topic %q (known: %s)", c.Topic, strings.Join(prime.Topics, ", ")),
			}
		}
		rendered, err := renderTopic(c.Topic, c.Harness)
		if err != nil {
			return err
		}
		fmt.Print(rendered)
		return nil
	}

	header, err := prime.FS.ReadFile("header.md")
	if err != nil {
		return fmt.Errorf("read embedded header: %w", err)
	}
	fmt.Print(string(header))
	props := provenance.Detect(provenance.Env{})
	fmt.Println("Current context:")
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

// planningFillValues are the per-harness values the planning topic substitutes
// into its own sentences. Substitution puts a harness-specific detail where the
// prose needs it — beside the instruction it qualifies — which a fragment
// appended below the whole topic can't do. planning is the only topic that
// varies this way; a second one would want its own value type, since these
// field names are planning's own.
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

// renderTopic assembles a topic for the selected harness: the base <topic>.md
// with its per-harness values substituted in, followed by the optional
// <topic>.<harness>.md fragment if one exists. A topic with no fragment for the
// harness (or the harness-neutral empty harness) renders as the base alone. The
// fragment files carry their own leading blank line, so concatenation reproduces
// the section spacing.
func renderTopic(topic, harness string) (string, error) {
	base, err := prime.FS.ReadFile(topic + ".md")
	if err != nil {
		return "", fmt.Errorf("read embedded topic %q: %w", topic, err)
	}
	body := string(base)
	if topic == "planning" {
		body, err = fillTopic(topic, body, planningFills(harness))
		if err != nil {
			return "", err
		}
	}
	if harness == "" {
		return body, nil
	}
	fragment, err := prime.FS.ReadFile(topic + "." + harness + ".md")
	if errors.Is(err, fs.ErrNotExist) {
		return body, nil
	}
	if err != nil {
		return "", fmt.Errorf("read embedded fragment %q: %w", topic+"."+harness+".md", err)
	}
	return body + string(fragment), nil
}

// fillTopic substitutes fills into a topic's prose. text/template, not
// html/template: the output is plain text an agent reads, and escaping would
// mangle it.
func fillTopic(topic, body string, fills planningFillValues) (string, error) {
	tmpl, err := template.New(topic).Parse(body)
	if err != nil {
		return "", fmt.Errorf("parse embedded topic %q: %w", topic, err)
	}
	var out strings.Builder
	if err := tmpl.Execute(&out, fills); err != nil {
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
