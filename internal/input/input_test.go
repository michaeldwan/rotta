package input

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func readAll(t *testing.T, r io.ReadCloser) string {
	t.Helper()
	if r == nil {
		return ""
	}
	defer r.Close()
	b, err := io.ReadAll(r)
	require.NoError(t, err, "read")
	return string(b)
}

func TestResolve(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "p.json")
	require.NoError(t, os.WriteFile(file, []byte(`{"k":"v"}`), 0o644))

	tests := []struct {
		name      string
		flag      string
		stdin     string
		wantBody  string
		wantNil   bool
		wantErr   bool
		errSubstr string
	}{
		{name: "literal_always_wins_ignoring_stdin", flag: `{"a":1}`, stdin: "junk", wantBody: `{"a":1}`},
		{name: "literal_with_empty_stdin", flag: `{"a":1}`, wantBody: `{"a":1}`},
		{name: "canonical_stdin_at_dash", flag: "@-", stdin: "line1\nline2\n", wantBody: "line1\nline2\n"},
		{name: "stdin_dash_alias", flag: "-", stdin: "x", wantBody: "x"},
		{name: "file", flag: "@" + file, wantBody: `{"k":"v"}`},
		{name: "file_missing_path", flag: "@", wantErr: true, errSubstr: "empty"},
		{name: "file_missing", flag: "@/nope/nonexistent.json", wantErr: true, errSubstr: "open"},
		{name: "absent_returns_nil_even_when_piped", flag: "", stdin: "hello", wantNil: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			r, err := Resolve(tc.flag, strings.NewReader(tc.stdin))
			if tc.wantErr {
				require.Error(t, err)
				if tc.errSubstr != "" {
					assert.Contains(t, err.Error(), tc.errSubstr)
				}
				return
			}
			require.NoError(t, err)
			if tc.wantNil {
				assert.Nil(t, r, "expected nil reader")
				return
			}
			assert.Equal(t, tc.wantBody, readAll(t, r))
		})
	}
}
