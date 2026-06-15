package main

import (
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/alecthomas/kong"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// withStdin temporarily swaps os.Stdin to a pipe carrying content and a TTY
// state simulated by the caller's data. Returns a restore function.
func withStdin(t *testing.T, content string) func() {
	t.Helper()
	orig := os.Stdin
	r, w, err := os.Pipe()
	require.NoError(t, err)
	os.Stdin = r
	go func() {
		_, _ = w.Write([]byte(content))
		w.Close()
	}()
	return func() {
		os.Stdin = orig
		r.Close()
	}
}

// TestPayloadAfterApply verifies kong fires the promoted AfterApply hook
// on the embedded Payload, that Reader is populated from each source, and
// that errors from input.Resolve surface as parse errors.
func TestPayloadAfterApply(t *testing.T) {
	type cmd struct{ Payload }

	dir := t.TempDir()
	filePath := filepath.Join(dir, "p.json")
	require.NoError(t, os.WriteFile(filePath, []byte(`{"k":"v"}`), 0o644))

	tests := []struct {
		name    string
		args    []string
		stdin   string
		want    string
		wantErr string
	}{
		{name: "file", args: []string{"--body=@" + filePath}, want: `{"k":"v"}`},
		{name: "explicit_stdin", args: []string{"--body=-"}, stdin: `{"piped":1}`, want: `{"piped":1}`},
		{name: "implicit_stdin", args: nil, stdin: `{"piped":2}`, want: `{"piped":2}`},
		{name: "literal_plus_piped_errors", args: []string{"--body", `{"x":1}`}, stdin: "junk", wantErr: "pick one source"},
		{name: "missing_file", args: []string{"--body=@/nope/missing.json"}, wantErr: "open "},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			restore := withStdin(t, tc.stdin)
			defer restore()

			c := cmd{}
			parser, err := kong.New(&c)
			require.NoError(t, err)
			_, err = parser.Parse(tc.args)
			if tc.wantErr != "" {
				require.Error(t, err)
				assert.Contains(t, err.Error(), tc.wantErr)
				return
			}
			require.NoError(t, err, "parse")
			require.NotNil(t, c.Reader, "Reader nil after AfterApply")
			defer c.Reader.Close()
			got, _ := io.ReadAll(c.Reader)
			assert.Equal(t, tc.want, string(got))
		})
	}
}
