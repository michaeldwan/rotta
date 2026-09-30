package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/config"
	"github.com/michaeldwan/things/prime"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestPrimeCLIMatchesMain pins `things prime` to main's output at 056b89a, so
// landing the MCP server changes nothing a project still on the CLI reads:
// the header, and every topic with no harness and each named one, with no
// config and with testdata/prime_cli/config.json (all three models, both
// hooks, and a pi model override) for the topics that read it.
//
// The golden files were captured from main's build, never from this code: in
// a directory outside any git repo, with THINGS_ISOLATED_DIR set to an empty
// directory or to one holding that config.json, `things prime <topic>
// [--harness <harness>]` for each file, and bare `things prime` up to its
// "## Current context" block for header.golden. Don't regenerate them from
// this build; a failure here means the CLI's frozen copy or its renderer
// drifted.
func TestPrimeCLIMatchesMain(t *testing.T) {
	golden := func(name string) string {
		t.Helper()
		data, err := os.ReadFile(filepath.Join("testdata", "prime_cli", name+".golden"))
		require.NoError(t, err)
		return string(data)
	}

	header, err := renderCLIHeader()
	require.NoError(t, err)
	assert.Equal(t, golden("header"), header, "header")

	configPath := filepath.Join("testdata", "prime_cli", config.FileName)
	for _, topic := range prime.CLITopics {
		for _, harness := range primeHarnesses {
			name := topic + "." + harness
			if harness == "" {
				name = topic + ".neutral"
			}
			out, err := renderCLITopic(topic, harness, config.Resolved{})
			require.NoError(t, err)
			assert.Equal(t, golden(name), out, name)

			if !topicRendersConfig(topic) {
				continue
			}
			resolved, err := loadPrimeConfig(configPath, harness)
			require.NoError(t, err)
			out, err = renderCLITopic(topic, harness, resolved)
			require.NoError(t, err)
			assert.Equal(t, golden(name+".configured"), out, name+".configured")
		}
	}
}

// TestPrimeCLITopicsConsistent couples the CLI's copy of the topic set —
// prime.CLITopics, the files in prime/cli/, and the index line in its
// header.md — so a topic main served can't lose its file or its index entry,
// and no file ships that the CLI doesn't serve.
func TestPrimeCLITopicsConsistent(t *testing.T) {
	header, err := fs.ReadFile(prime.CLIFS, "header.md")
	require.NoError(t, err)

	for _, topic := range prime.CLITopics {
		_, err := fs.ReadFile(prime.CLIFS, topic+".md")
		assert.NoErrorf(t, err, "prime.CLITopics lists %q but prime/cli/%s.md is not embedded", topic, topic)
		assert.Containsf(t, string(header), topic,
			"topic %q is not advertised in the CLI header's index line", topic)
	}

	entries, err := fs.ReadDir(prime.CLIFS, ".")
	require.NoError(t, err)
	for _, e := range entries {
		name := e.Name()
		if name == "header.md" {
			continue
		}
		stem := strings.TrimSuffix(name, ".md")
		if topic, harness, isFragment := strings.Cut(stem, "."); isFragment {
			assert.Containsf(t, prime.CLITopics, topic,
				"fragment %q names topic %q which is not in prime.CLITopics", name, topic)
			assert.Containsf(t, prime.Harnesses, harness,
				"fragment %q names harness %q which is not in prime.Harnesses", name, harness)
			continue
		}
		assert.Containsf(t, prime.CLITopics, stem,
			"embedded prime/cli/%s is not in prime.CLITopics", name)
	}
}

// TestPrimeHeaderCoversCLICommands couples the CLI header's command reference
// to the Kong CLI struct: every command must either be documented in prime or be in the
// deliberate exclusion set below. Adding a command without surfacing it (or
// consciously excluding it) fails here instead of letting the agent-facing guide
// silently drift from the real command surface — the drift this guards against
// is exactly what bit AGENTS.md/docs/ARCHITECTURE.md before. The CLI header is
// frozen, so a new agent command belongs in the MCP text and the exclusion set.
func TestPrimeHeaderCoversCLICommands(t *testing.T) {
	header, err := renderCLIHeader()
	require.NoError(t, err)

	// Commands prime intentionally omits from the agent command reference:
	// human-only UIs and operational/meta commands.
	excluded := map[string]bool{
		"web":     true, // human-only browser dashboard
		"serve":   true, // human-run server daemon, the same server as web
		"setup":   true, // human-run install; README documents it
		"backup":  true, // operational — documented in the operating topic, not the prime header
		"scope":   true, // operational — documented in the operating topic, not the prime header
		"version": true, // meta
	}

	cli := reflect.TypeFor[CLI]()
	for f := range cli.Fields() {
		if _, ok := f.Tag.Lookup("cmd"); !ok {
			continue // non-command field (e.g. the global --db flag)
		}
		name := strings.ToLower(f.Name) // kong's default command name
		if excluded[name] {
			continue
		}
		assert.Containsf(t, header, "things "+name,
			"command %q is in the Kong CLI but absent from prime/cli/header.md — document it in prime or add it to the exclusion set deliberately", name)
	}
}

// TestPrimeHeaderCoversMCPTools couples the MCP header's tool list to the
// tools the MCP server serves, plus the prime tool that serves topics.
func TestPrimeHeaderCoversMCPTools(t *testing.T) {
	names := []string{"prime"}
	for _, tool := range mcpTools() {
		names = append(names, tool.name)
	}
	for _, harness := range primeHarnesses {
		header, err := renderHeader(harness)
		require.NoError(t, err)
		for _, name := range names {
			assert.Containsf(t, header, "`"+name+"`",
				"MCP tool %q is served but absent from the MCP-rendered header for %q", name, harness)
		}
	}
}
