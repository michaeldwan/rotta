package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/michaeldwan/things/prime"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// repoManifest loads the real prime/manifest.json so the tests cover the shipped
// manifest, not a fixture that can drift from it.
func repoManifest(t *testing.T) *Manifest {
	t.Helper()
	m, err := loadManifest(filepath.Join("..", "..", "prime", "manifest.json"))
	require.NoError(t, err)
	return m
}

// TestManifestTopicsAndHarnessesCoupled is the F1 coupling guard: every skill in
// the manifest must point at a topic the binary actually serves (one in
// prime.Topics, the same set `things prime` validates --topic against) and list
// only harnesses the generator emits for (harnesses == prime.Harnesses, the same
// set `things prime` validates --harness against). Without this, a topic or
// harness rename could ship a SKILL.md redirecting to a `things prime <topic>
// --harness <harness>` that errors, with the suite still green. prime.CLITopics
// stays honest against the embedded .md files via TestPrimeCLITopicsConsistent, so
// membership here means the topic is servable.
func TestManifestTopicsAndHarnessesCoupled(t *testing.T) {
	m := repoManifest(t)
	for _, s := range m.Skills {
		assert.Contains(t, prime.CLITopics, s.Topic,
			"skill %q points at topic %q, absent from prime.CLITopics, so `things prime %s` cannot serve it", s.Name, s.Topic, s.Topic)
		for _, h := range s.Harnesses {
			assert.Contains(t, harnesses, h,
				"skill %q lists harness %q outside the accepted set", s.Name, h)
		}
	}
}

// TestManifestMCPSkillsCoupled is the same guard for the MCP-backed skills: each
// points at a topic the MCP server's prime tool serves (prime.Topics), and ships
// only to a harness that also gets the skill's CLI-backed pointer, since the
// extension registers one tree or the other under the same /skill: name.
func TestManifestMCPSkillsCoupled(t *testing.T) {
	m := repoManifest(t)
	for _, s := range m.Skills {
		if len(s.MCPHarnesses) == 0 {
			continue
		}
		assert.Contains(t, prime.Topics, s.Topic,
			"skill %q points at topic %q, which the MCP prime tool does not serve", s.Name, s.Topic)
		for _, h := range s.MCPHarnesses {
			assert.Contains(t, s.Harnesses, h,
				"skill %q ships an MCP-backed pointer to %q without its CLI-backed one", s.Name, h)
		}
	}
}

// TestGeneratorHarnessesMatchPrime pins the generator's harness set to the single
// prime.Harnesses vocabulary. The CLI derives the accepted --harness set from the
// same source, so this equality is what makes a generated `--harness` pointer
// impossible to reject: if someone reintroduces a local literal that drifts from
// prime.Harnesses, this fails before a stale SKILL.md can ship.
func TestGeneratorHarnessesMatchPrime(t *testing.T) {
	assert.Equal(t, prime.Harnesses, harnesses)
}

// TestManifestCoversAllSkills pins the shipped skills and their topic mappings,
// including the execute -> executing rename.
func TestManifestCoversAllSkills(t *testing.T) {
	m := repoManifest(t)
	topics := map[string]string{}
	for _, s := range m.Skills {
		topics[s.Name] = s.Topic
		assert.NotEmpty(t, s.Description, "skill %q needs a description", s.Name)
		assert.NotEmpty(t, s.Harnesses, "skill %q ships to no harness", s.Name)
	}
	assert.Equal(t, map[string]string{
		"planning": "planning",
		"triage":   "triage",
		"execute":  "executing",
	}, topics)
}

func TestManifestExecuteDescriptionNamesEndPass(t *testing.T) {
	m := repoManifest(t)
	var description string
	for _, skill := range m.Skills {
		if skill.Name == "execute" {
			description = skill.Description
			break
		}
	}
	require.NotEmpty(t, description)
	assert.Contains(t, description, "claim ready work in dependency order")
	assert.Contains(t, description, "configured `after_run` hook across the full change")
	assert.Contains(t, description, "Given plans stay open for human review")
	assert.Contains(t, description, "given tasks close after the end pass")
}

// TestDirNameRule covers the directory-name rule: bare under claude-code,
// things- prefixed everywhere else.
func TestDirNameRule(t *testing.T) {
	assert.Equal(t, "execute", dirName("execute", "claude-code"))
	assert.Equal(t, "things-execute", dirName("execute", "pi"))
	assert.Equal(t, "planning", dirName("planning", "claude-code"))
	assert.Equal(t, "things-planning", dirName("planning", "pi"))
}

// TestRenderHarnessNamesAndFlags walks the rendered output per harness and
// asserts both the directory name and the --harness flag in the redirect body.
// This is the generator-output contract the leaf names.
func TestRenderHarnessNamesAndFlags(t *testing.T) {
	m := repoManifest(t)

	cc := m.RenderHarness("claude-code")
	require.Contains(t, cc, "execute", "claude-code must emit bare execute/ for /things:execute")
	assert.NotContains(t, cc, "things-execute", "claude-code must not emit a things- prefix")
	assert.Contains(t, cc["execute"], "things prime executing --harness claude-code")
	assert.Contains(t, cc["planning"], "things prime planning --harness claude-code")

	pi := m.RenderHarness("pi")
	require.Contains(t, pi, "things-execute", "pi must emit things-execute/")
	assert.NotContains(t, pi, "execute", "pi must not emit a bare execute/")
	assert.Contains(t, pi["things-execute"], "things prime executing --harness pi")
	assert.Contains(t, pi["things-execute"], "Procedure lives in `things prime executing`.\"\n",
		"the CLI-backed description keeps its CLI suffix")
}

// TestRenderMCPHarness covers the MCP-backed pointers: pi gets all three under
// the same directory names as its CLI-backed tree, each loads its topic from
// the things MCP server's prime tool, and none names the CLI. Claude Code gets
// none; it starts procedures from the server's prompts.
func TestRenderMCPHarness(t *testing.T) {
	m := repoManifest(t)

	assert.Empty(t, m.RenderMCPHarness("claude-code"))

	pi := m.RenderMCPHarness("pi")
	topics := map[string]string{
		"things-execute":  "executing",
		"things-planning": "planning",
		"things-triage":   "triage",
	}
	require.Len(t, pi, len(topics))
	for dir, topic := range topics {
		body, ok := pi[dir]
		require.True(t, ok, "pi must emit an MCP-backed %s/", dir)
		assert.Contains(t, body, "`mcp__things__prime`", dir)
		assert.Contains(t, body, `{"topic": "`+topic+`"}`, dir)
		assert.NotContains(t, body, "things prime", "%s must not point at the CLI", dir)
		assert.NotContains(t, body, "--harness", dir)
	}
	assert.Contains(t, pi["things-execute"], "The ids to execute are the ones given with this skill.")
	assert.NotContains(t, pi["things-planning"], "ids")
}

// TestRenderedCLISkillsMatchMain pins the CLI-backed pi pointers to what main
// shipped before the MCP-backed tree existed, so a project that hasn't moved to
// MCP loads byte-identical skills. The expected text is main's renderSkill
// output for the manifest as it was then.
func TestRenderedCLISkillsMatchMain(t *testing.T) {
	m := repoManifest(t)
	pi := m.RenderHarness("pi")
	assert.Equal(t, `---
name: things-execute
description: "Drive one or more filed `+"`things`"+` plans or tasks autonomously: claim ready work in dependency order, have each task built, close and commit completed work, then run the project checks and configured `+"`after_run`"+` hook across the full change before verifying goals. Given plans stay open for human review; given tasks close after the end pass. Use when the user says '/things-execute <id> [<id>...]', 'things-execute <plan-id>', 'build out this plan/task end to end', or hands off one or more things ids to run autonomously. Takes one or more things ids (plans and/or tasks) as arguments. Procedure lives in `+"`things prime executing`"+`."
---

# things-execute

The procedure lives in the binary, always current with the tool. Run it and follow it:

`+"```"+`
things prime executing --harness pi
`+"```"+`

This skill is only the discovery pointer — no procedure lives here. When the how-to
changes, it changes in the binary, and this file stays a one-line redirect.
`, pi["things-execute"])
}

// TestRenderedFrontmatterNameMatchesDir asserts the cosmetic frontmatter name
// tracks the directory name and the body is a thin redirect, not a fat procedure.
func TestRenderedFrontmatterNameMatchesDir(t *testing.T) {
	m := repoManifest(t)
	for _, harness := range harnesses {
		for tree, skills := range map[string]map[string]string{
			harness:          m.RenderHarness(harness),
			mcpTree(harness): m.RenderMCPHarness(harness),
		} {
			for dir, body := range skills {
				assert.Contains(t, body, "name: "+dir, "%s/%s frontmatter name must match dir", tree, dir)
				assert.Contains(t, body, "discovery pointer", "%s/%s must stay a thin pointer", tree, dir)
				// The pointer template is ~16 lines; cap well below a real procedure
				// so a fat skill body can't sneak back in.
				assert.Less(t, len(strings.Split(body, "\n")), 25, "%s/%s pointer should stay short", tree, dir)
			}
		}
	}
}

// TestWriteStaging renders to a temp tree and checks the on-disk layout: bare
// names under claude-code/, things- prefixed everywhere else.
func TestWriteStaging(t *testing.T) {
	m := repoManifest(t)
	dest := t.TempDir()
	written, err := writeStaging(m, dest)
	require.NoError(t, err)
	assert.Contains(t, written, filepath.Join("claude-code", "execute", "SKILL.md"))
	assert.Contains(t, written, filepath.Join("pi", "things-execute", "SKILL.md"))

	assert.Contains(t, written, filepath.Join("pi-mcp", "things-execute", "SKILL.md"))

	assert.FileExists(t, filepath.Join(dest, "claude-code", "execute", "SKILL.md"))
	assert.FileExists(t, filepath.Join(dest, "pi", "things-execute", "SKILL.md"))
	assert.FileExists(t, filepath.Join(dest, "pi-mcp", "things-execute", "SKILL.md"))
	assert.NoFileExists(t, filepath.Join(dest, "claude-code", "things-execute", "SKILL.md"))
	assert.NoDirExists(t, filepath.Join(dest, "claude-code-mcp"))
}

// TestWriteStagingRefusesSourceTree guards the RemoveAll: a dest holding
// manifest.json is a source tree, and staging into it would wipe the manifest
// the render was sourced from.
func TestWriteStagingRefusesSourceTree(t *testing.T) {
	m := repoManifest(t)
	dest := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dest, "manifest.json"), []byte("{}"), 0o644))

	_, err := writeStaging(m, dest)
	require.Error(t, err)
	assert.FileExists(t, filepath.Join(dest, "manifest.json"), "the guard must fire before RemoveAll")
}
