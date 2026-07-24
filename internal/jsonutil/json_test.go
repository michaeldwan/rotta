package jsonutil

import (
	"bytes"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNewEncoderDoesNotEscapeHTML(t *testing.T) {
	var buf bytes.Buffer
	require.NoError(t, NewEncoder(&buf).Encode(map[string]string{"value": "<&>"}))
	assert.Equal(t, "{\"value\":\"<&>\"}\n", buf.String())
}

func TestMarshalDoesNotEscapeHTMLOrAppendNewline(t *testing.T) {
	got, err := Marshal(map[string]string{"value": "<&>"})
	require.NoError(t, err)
	assert.Equal(t, "{\"value\":\"<&>\"}", string(got))
}
