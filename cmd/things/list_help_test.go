package main

import (
	"bytes"
	"strings"
	"testing"

	"github.com/alecthomas/kong"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestListHelpDocumentsTrueOnlyStaleFilter(t *testing.T) {
	var stdout, stderr bytes.Buffer
	parser, err := kong.New(
		&CLI{},
		kong.Name("things"),
		kong.Writers(&stdout, &stderr),
	)
	require.NoError(t, err)

	ctx, err := parser.Parse([]string{"list"})
	require.NoError(t, err)
	require.NoError(t, ctx.PrintUsage(false))

	help := stdout.String()
	assert.Contains(t, help, `"stale": true`)
	assert.Contains(t, strings.Join(strings.Fields(help), " "), "stale:true keeps only live things untouched for more than 14 days.")
}
