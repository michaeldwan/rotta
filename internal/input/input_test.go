package input

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func readAll(t *testing.T, r io.ReadCloser) string {
	t.Helper()
	if r == nil {
		return ""
	}
	defer r.Close()
	b, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return string(b)
}

func TestResolve(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "p.json")
	if err := os.WriteFile(file, []byte(`{"k":"v"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name      string
		flag      string
		stdin     string
		tty       bool
		wantBody  string
		wantNil   bool
		wantErr   bool
		errSubstr string
	}{
		{name: "literal_with_tty_stdin", flag: `{"a":1}`, tty: true, wantBody: `{"a":1}`},
		{name: "literal_with_piped_stdin_errors", flag: `{"a":1}`, stdin: "junk", tty: false, wantErr: true, errSubstr: "pick one source"},
		{name: "explicit_stdin", flag: "-", stdin: "line1\nline2\n", tty: false, wantBody: "line1\nline2\n"},
		{name: "explicit_stdin_even_when_tty", flag: "-", stdin: "x", tty: true, wantBody: "x"},
		{name: "file", flag: "@" + file, tty: true, wantBody: `{"k":"v"}`},
		{name: "file_missing_path", flag: "@", tty: true, wantErr: true, errSubstr: "empty"},
		{name: "file_missing", flag: "@/nope/nonexistent.json", tty: true, wantErr: true, errSubstr: "open"},
		{name: "implicit_stdin_when_piped", flag: "", stdin: "hello", tty: false, wantBody: "hello"},
		{name: "absent_with_tty_returns_nil", flag: "", tty: true, wantNil: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			r, err := Resolve(tc.flag, strings.NewReader(tc.stdin), tc.tty)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error")
				}
				if tc.errSubstr != "" && !strings.Contains(err.Error(), tc.errSubstr) {
					t.Fatalf("error %q does not contain %q", err.Error(), tc.errSubstr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.wantNil {
				if r != nil {
					t.Errorf("expected nil reader")
				}
				return
			}
			if got := readAll(t, r); got != tc.wantBody {
				t.Errorf("body=%q want %q", got, tc.wantBody)
			}
		})
	}
}
