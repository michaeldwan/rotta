package main

import (
	"strings"
	"testing"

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
