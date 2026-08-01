package main

import (
	"reflect"
	"strings"
	"testing"

	"github.com/michaeldwan/things/prime"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestPrimeHeaderCoversCLICommands couples header.md's command reference to the
// Kong CLI struct: every command must either be documented in prime or be in the
// deliberate exclusion set below. Adding a command without surfacing it (or
// consciously excluding it) fails here instead of letting the agent-facing guide
// silently drift from the real command surface — the drift this guards against
// is exactly what bit AGENTS.md/docs/ARCHITECTURE.md before.
func TestPrimeHeaderCoversCLICommands(t *testing.T) {
	header, err := prime.FS.ReadFile("header.md")
	require.NoError(t, err)

	// Commands prime intentionally omits from the agent command reference:
	// human-only UIs and operational/meta commands. setup is NOT here — the
	// header documents it directly (see SETUP), since it's the only place
	// a foreign project can learn how to install the skills at all.
	excluded := map[string]bool{
		"tui":     true, // human-only terminal UI
		"web":     true, // human-only browser dashboard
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
		assert.Containsf(t, string(header), "things "+name,
			"command %q is in the Kong CLI but absent from header.md — document it in prime or add it to the exclusion set deliberately", name)
	}
}
