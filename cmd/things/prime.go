package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"slices"
	"strings"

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
	// actor/host/session are first-class identity columns now (stamped per write),
	// not properties, so read them from provenance directly. host always resolves
	// (os.Hostname fallback); session is blank for a human-shaped write.
	fmt.Printf("  actor:      %s\n", orDash(provenance.CurrentActor()))
	fmt.Printf("  host:       %s\n", orDash(provenance.CurrentHost()))
	fmt.Printf("  session:    %s\n", orDash(provenance.CurrentSession()))
	return nil
}

// renderTopic assembles a topic for the selected harness: the base
// <topic>.md, followed by the optional <topic>.<harness>.md fragment if one
// exists. A topic with no fragment for the harness (or the harness-neutral
// empty harness) renders as the base file alone. The fragment files carry their
// own leading blank line, so concatenation reproduces the section spacing.
func renderTopic(topic, harness string) (string, error) {
	base, err := prime.FS.ReadFile(topic + ".md")
	if err != nil {
		return "", fmt.Errorf("read embedded topic %q: %w", topic, err)
	}
	if harness == "" {
		return string(base), nil
	}
	fragment, err := prime.FS.ReadFile(topic + "." + harness + ".md")
	if errors.Is(err, fs.ErrNotExist) {
		return string(base), nil
	}
	if err != nil {
		return "", fmt.Errorf("read embedded fragment %q: %w", topic+"."+harness+".md", err)
	}
	return string(base) + string(fragment), nil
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
// strOrDash, for provenance values read directly (actor/host/session) rather than
// from the property bag.
func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}
