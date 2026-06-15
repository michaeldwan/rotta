package main

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestPrimeTopicsConsistent couples the three independent copies of the topic
// set — topicOrder, the embedded topics/*.md files, and the index line printed
// in primeHeader — so adding or renaming a topic without updating all three
// fails here instead of rotting silently (an unreachable file, a topic missing
// from the index, or a topicOrder name with no backing file that only errors at
// runtime).
func TestPrimeTopicsConsistent(t *testing.T) {
	entries, err := topicFiles.ReadDir("topics")
	require.NoError(t, err)

	embedded := make(map[string]bool, len(entries))
	for _, e := range entries {
		name := strings.TrimSuffix(e.Name(), ".md")
		embedded[name] = true
	}

	require.Len(t, topicOrder, len(embedded),
		"topicOrder and embedded topics/*.md must be 1:1")

	for _, topic := range topicOrder {
		assert.True(t, embedded[topic],
			"topicOrder lists %q but topics/%s.md is not embedded", topic, topic)
		assert.Contains(t, primeHeader, topic,
			"topic %q is not advertised in the bare-prime index line", topic)
	}
}
