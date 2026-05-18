package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alecthomas/kong"
)

// withStdin temporarily swaps os.Stdin to a pipe carrying content and a TTY
// state simulated by the caller's data. Returns a restore function.
func withStdin(t *testing.T, content string) func() {
	t.Helper()
	orig := os.Stdin
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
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
	if err := os.WriteFile(filePath, []byte(`{"k":"v"}`), 0o644); err != nil {
		t.Fatal(err)
	}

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
			if err != nil {
				t.Fatal(err)
			}
			_, err = parser.Parse(tc.args)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("err=%v, want substring %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			if c.Reader == nil {
				t.Fatal("Reader nil after AfterApply")
			}
			defer c.Reader.Close()
			got, _ := io.ReadAll(c.Reader)
			if string(got) != tc.want {
				t.Errorf("body=%q want %q", got, tc.want)
			}
		})
	}
}
