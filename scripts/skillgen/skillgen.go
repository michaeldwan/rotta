// Package main holds the skill generator: it reads the single skills manifest
// (prime/manifest.json) and renders, per harness, a thin SKILL.md that points at
// `things prime <topic> --harness <harness>`. For the harnesses a skill lists in
// mcp_harnesses it also renders a second tree whose SKILL.md points at the
// things MCP server's `prime` tool instead, for projects that reach things over
// MCP. There is no hand-maintained per-harness SKILL.md — directory names and
// the --harness flag are derived from the manifest, so the namespacing rule
// (Claude bare, others prefixed) lives as data in one place.
//
// This generator renders SKILL.md pointers ONLY. It does not render the prime
// topic files — that is `things prime`'s own renderer. The two share only the
// pinned vocabulary (topic names, the --harness flag, the harness enum), never
// template code; this generator never parses a topic file.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/michaeldwan/things/prime"
)

// harnessClaudeCode owns a plugin namespace (`things:`), so its skills carry bare
// names invoked `/things:<name>`; the other harnesses carry the `things-` prefix
// in the directory and frontmatter name.
const harnessClaudeCode = "claude-code"

// harnesses is the set this generator emits a SKILL.md for, read from the single
// prime.Harnesses vocabulary the CLI also validates --harness against — so a
// generated pointer can never name a harness `things prime` would reject.
var harnesses = prime.Harnesses

// Skill is one entry in the manifest. name is the canonical skill name (bare,
// no things- prefix); topic is the prime topic it redirects to (usually
// identical to name, but execute -> executing); harnesses lists which harnesses
// ship the CLI-backed skill, and mcp_harnesses which also ship the MCP-backed
// one. cli_description_suffix is appended to description in the CLI-backed
// skill only. mcp_arguments, when set, is a sentence the MCP-backed skill adds
// saying what the text given with the skill is.
type Skill struct {
	Name                 string   `json:"name"`
	Topic                string   `json:"topic"`
	Description          string   `json:"description"`
	CLIDescriptionSuffix string   `json:"cli_description_suffix"`
	Harnesses            []string `json:"harnesses"`
	MCPHarnesses         []string `json:"mcp_harnesses"`
	MCPArguments         string   `json:"mcp_arguments"`
}

// Manifest is the top-level shape of prime/manifest.json.
type Manifest struct {
	Skills []Skill `json:"skills"`
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func loadManifest(path string) (*Manifest, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("reading manifest: %w", err)
	}
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("parsing manifest %s: %w", path, err)
	}
	return &m, nil
}

// dirName is the SKILL.md directory name for a skill under a harness — the
// invocation lever the whole feature turns on. claude-code uses the bare name
// (the plugin namespace supplies `things:`); the others prefix with `things-`.
func dirName(skillName, harness string) string {
	if harness == harnessClaudeCode {
		return skillName
	}
	return "things-" + skillName
}

// mcpTree is the staging directory for a harness's MCP-backed skills, beside
// its CLI-backed tree: dist/skills/pi-mcp next to dist/skills/pi.
func mcpTree(harness string) string {
	return harness + "-mcp"
}

// mcpServer is the server name the MCP-backed skills expect the project's MCP
// config to give things; the harness exposes its tools as
// mcp__<server>__<tool>.
const mcpServer = "things"

// renderSkill builds the SKILL.md body for one skill under one harness: YAML
// frontmatter (cosmetic name + the manifest description) and a one-line redirect
// to `things prime <topic> --harness <harness>`.
func renderSkill(s Skill, harness string) string {
	name := dirName(s.Name, harness)
	return fmt.Sprintf(`---
name: %s
description: %s
---

# %s

The procedure lives in the binary, always current with the tool. Run it and follow it:

`+"```"+`
things prime %s --harness %s
`+"```"+`

This skill is only the discovery pointer — no procedure lives here. When the how-to
changes, it changes in the binary, and this file stays a one-line redirect.
`, name, jsonString(s.Description+s.CLIDescriptionSuffix), name, s.Topic, harness)
}

// renderMCPSkill builds the MCP-backed SKILL.md for one skill under one
// harness: the same frontmatter name, the description without its CLI suffix,
// and a redirect to the things MCP server's prime tool for the skill's topic.
// The server renders the topic for the harness the client names, so the
// pointer carries no --harness flag.
func renderMCPSkill(s Skill, harness string) string {
	name := dirName(s.Name, harness)
	arguments := ""
	if s.MCPArguments != "" {
		arguments = "\n" + s.MCPArguments + "\n"
	}
	return fmt.Sprintf(`---
name: %s
description: %s
---

# %s

The procedure lives in the things MCP server, always current with the tool. Call its
`+"`prime`"+` tool, `+"`mcp__%s__prime`"+`, with this input and follow the procedure it returns:

`+"```json"+`
{"topic": %s}
`+"```"+`
%s
This skill is only the discovery pointer — no procedure lives here. When the how-to
changes, it changes in the server, and this file stays a one-line redirect.
`, name, jsonString(s.Description), name, mcpServer, jsonString(s.Topic), arguments)
}

// jsonString renders a string as a JSON-quoted scalar, which is valid YAML and
// safely escapes the em-dashes, quotes, and colons in skill descriptions. HTML
// escaping is off so `<id>` stays literal rather than becoming <id> in
// the frontmatter a human reads.
func jsonString(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	// Encoding a plain string cannot fail, so the error is unreachable.
	_ = enc.Encode(s)
	return strings.TrimRight(buf.String(), "\n")
}

// RenderHarness returns the SKILL.md files for one harness, keyed by directory
// name, for every skill in the manifest that ships to that harness.
func (m *Manifest) RenderHarness(harness string) map[string]string {
	out := make(map[string]string)
	for _, s := range m.Skills {
		if !slices.Contains(s.Harnesses, harness) {
			continue
		}
		out[dirName(s.Name, harness)] = renderSkill(s, harness)
	}
	return out
}

// RenderMCPHarness returns the MCP-backed SKILL.md files for one harness, keyed
// by directory name, for every skill that lists the harness in mcp_harnesses.
// The directory names match RenderHarness's, so the same /skill: command loads
// whichever tree the harness registers for a project.
func (m *Manifest) RenderMCPHarness(harness string) map[string]string {
	out := make(map[string]string)
	for _, s := range m.Skills {
		if !slices.Contains(s.MCPHarnesses, harness) {
			continue
		}
		out[dirName(s.Name, harness)] = renderMCPSkill(s, harness)
	}
	return out
}

// writeStaging renders every harness into dest/<harness>/<dir>/SKILL.md, and
// its MCP-backed skills into dest/<harness>-mcp/<dir>/SKILL.md, clearing
// dest first so a removed skill leaves no stale file behind. It returns the
// written paths (relative to dest) so the caller can report them without
// re-rendering.
func writeStaging(m *Manifest, dest string) ([]string, error) {
	// writeStaging owns dest: it wipes the whole tree before rendering. Refuse a
	// dest that holds the manifest, so a wrong path (e.g. "prime") can't delete
	// the committed source it was rendered from.
	if fileExists(filepath.Join(dest, "manifest.json")) {
		return nil, fmt.Errorf("refusing to stage into %s: it holds manifest.json (a source tree, not a staging dir)", dest)
	}
	if err := os.RemoveAll(dest); err != nil {
		return nil, fmt.Errorf("clearing staging dir: %w", err)
	}
	var written []string
	write := func(tree string, skills map[string]string) error {
		for dir, body := range skills {
			rel := filepath.Join(tree, dir, "SKILL.md")
			path := filepath.Join(dest, rel)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				return fmt.Errorf("creating %s: %w", filepath.Dir(path), err)
			}
			if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
				return fmt.Errorf("writing %s: %w", path, err)
			}
			written = append(written, rel)
		}
		return nil
	}
	for _, harness := range harnesses {
		if err := write(harness, m.RenderHarness(harness)); err != nil {
			return nil, err
		}
		if err := write(mcpTree(harness), m.RenderMCPHarness(harness)); err != nil {
			return nil, err
		}
	}
	return written, nil
}

func main() {
	manifestPath := "prime/manifest.json"
	// Default into dist/ (gitignored build output), never inside the committed
	// prime/ source tree: writeStaging clears dest with RemoveAll, so a dest
	// nested under prime/ would wipe the manifest and topic files it just read.
	// The embed-assets mise task copies this dist/ tree into the embedded payload
	// the binary bakes in.
	dest := filepath.Join("dist", "skills")
	args := os.Args[1:]
	if len(args) >= 1 {
		manifestPath = args[0]
	}
	if len(args) >= 2 {
		dest = args[1]
	}

	m, err := loadManifest(manifestPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	written, err := writeStaging(m, dest)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	// Report what landed, deterministically, so a build log shows the payload.
	slices.Sort(written)
	for _, rel := range written {
		fmt.Println(filepath.Join(dest, rel))
	}
}
