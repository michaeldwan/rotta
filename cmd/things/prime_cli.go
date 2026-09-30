package main

import (
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"text/template"

	"github.com/michaeldwan/things/internal/config"
	"github.com/michaeldwan/things/prime"
)

// The CLI's prime renders prime.CLIFS, the frozen copy of main's text, the
// way main rendered it: the header as written, and a topic as its base plus
// any harness fragment, with values filled in only for the topics that take
// them. TestPrimeCLIMatchesMain pins the output to golden files captured from
// main's build. Prime changes go to the MCP text; this file and prime/cli/
// are deleted together when the CLI's agent commands are removed.

// renderCLIHeader returns the bare-prime header `things prime` prints before
// its context block.
func renderCLIHeader() (string, error) {
	body, err := fs.ReadFile(prime.CLIFS, "header.md")
	if err != nil {
		return "", fmt.Errorf("read embedded header: %w", err)
	}
	return string(body), nil
}

// renderCLITopic assembles a topic of the frozen copy for harness: the base
// <topic>.md followed by the optional <topic>.<harness>.md fragment, then the
// topic's resolved values filled into the whole. A topic with no values is
// the concatenation as written.
func renderCLITopic(topic, harness string, resolved config.Resolved) (string, error) {
	base, err := fs.ReadFile(prime.CLIFS, topic+".md")
	if err != nil {
		return "", fmt.Errorf("read embedded topic %q: %w", topic, err)
	}
	body := string(base)
	if harness != "" {
		fragment, err := fs.ReadFile(prime.CLIFS, topic+"."+harness+".md")
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", fmt.Errorf("read embedded fragment %q: %w", topic+"."+harness+".md", err)
		}
		body += string(fragment)
	}
	var fills any
	switch topic {
	case "planning":
		fills = planningFills(harness)
	case "implementing":
		fills = implementingFills(resolved.Hooks)
	case "executing":
		fills = cliExecutingFills(harness, resolved)
	default:
		return body, nil
	}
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

// cliExecutingFills is executingFills with the CLI's implementing command,
// which carries the executor's --harness so the implementer loads the same
// harness's variant.
func cliExecutingFills(harness string, resolved config.Resolved) executingFillValues {
	fills := executingFills(resolved)
	fills.ImplementingCommand = "`things prime implementing`"
	if harness != "" {
		fills.ImplementingCommand = fmt.Sprintf("`things prime implementing --harness %s`", harness)
	}
	return fills
}
