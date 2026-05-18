package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/thingserr"
)

// echoLine is a generic lineFunc that decodes raw into a generic map,
// echoes it back, and errors on a "fail" key. Used to exercise runStream
// independently of any specific command.
func echoLine(enc *json.Encoder, raw []byte) bool {
	var m map[string]any
	if err := strictDecode(raw, &m); err != nil {
		return writeLineError(enc, err, raw)
	}
	if _, fail := m["fail"]; fail {
		return writeLineError(enc, &thingserr.ValidationError{Message: "asked to fail"}, raw)
	}
	_ = enc.Encode(m)
	return false
}

func reader(s string) io.ReadCloser { return io.NopCloser(strings.NewReader(s)) }

func TestRunStream(t *testing.T) {
	tests := []struct {
		name        string
		input       io.ReadCloser
		wantErrIs   error // errors.Is target; nil = no error
		wantErrCode string
		wantStdout  []string // substrings expected on stdout
		notStdout   []string // substrings that must NOT appear
	}{
		{
			name:        "nil_reader_is_missing_payload",
			input:       nil,
			wantErrCode: "validation",
		},
		{
			name:        "empty_input_is_missing_payload",
			input:       reader(""),
			wantErrCode: "validation",
		},
		{
			name:        "whitespace_only_is_missing_payload",
			input:       reader("   \n\t  \n"),
			wantErrCode: "validation",
		},
		{
			name:       "single_line_round_trip",
			input:      reader(`{"title":"x"}`),
			wantStdout: []string{`"title":"x"`},
		},
		{
			name:       "multi_line_positional",
			input:      reader("{\"a\":1}\n{\"a\":2}\n{\"a\":3}\n"),
			wantStdout: []string{`"a":1`, `"a":2`, `"a":3`},
		},
		{
			name:       "blank_lines_skipped",
			input:      reader("\n{\"a\":1}\n\n   \n{\"a\":2}\n\n"),
			wantStdout: []string{`"a":1`, `"a":2`},
		},
		{
			name:      "parse_error_yields_per_line_envelope",
			input:     reader("not json\n"),
			wantErrIs: errSilentExit,
			wantStdout: []string{
				`"error":`,
				`"code":"invalid_json"`,
				`"input":"not json"`,
			},
		},
		{
			name:      "partial_failure_continues",
			input:     reader("{\"a\":1}\n{\"fail\":true}\n{\"a\":3}\n"),
			wantErrIs: errSilentExit,
			wantStdout: []string{
				`"a":1`,
				`"error":"asked to fail"`,
				`"a":3`,
			},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			err := runStream(tc.input, &buf, "test", echoLine)

			switch {
			case tc.wantErrIs != nil:
				if !errors.Is(err, tc.wantErrIs) {
					t.Fatalf("err=%v, want errors.Is(%v)", err, tc.wantErrIs)
				}
			case tc.wantErrCode != "":
				se := thingserr.AsStructured(err)
				if se.ErrorCode() != tc.wantErrCode {
					t.Fatalf("err code=%q, want %q (err=%v)", se.ErrorCode(), tc.wantErrCode, err)
				}
			default:
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
			}

			out := buf.String()
			for _, want := range tc.wantStdout {
				if !strings.Contains(out, want) {
					t.Errorf("stdout missing %q\nfull output:\n%s", want, out)
				}
			}
			for _, no := range tc.notStdout {
				if strings.Contains(out, no) {
					t.Errorf("stdout unexpectedly contains %q\nfull output:\n%s", no, out)
				}
			}
		})
	}
}

func TestRunStreamCountsLines(t *testing.T) {
	// N input lines → N output lines (positional alignment).
	var buf bytes.Buffer
	in := reader(strings.Repeat(`{"k":"v"}` + "\n", 5))
	if err := runStream(in, &buf, "test", echoLine); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	got := strings.Count(buf.String(), "\n")
	if got != 5 {
		t.Errorf("got %d output lines, want 5\noutput:\n%s", got, buf.String())
	}
}

func TestStrictDecode(t *testing.T) {
	tests := []struct {
		name      string
		raw       string
		wantCode  string
		wantField string
	}{
		{name: "valid", raw: `{"a":1}`},
		{name: "unknown_field", raw: `{"a":1,"unknown":2}`, wantCode: "invalid_json"},
		{name: "malformed", raw: `not json`, wantCode: "invalid_json"},
		{name: "trailing_data", raw: `{"a":1}{"b":2}`, wantCode: "invalid_json"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var v struct {
				A int `json:"a"`
			}
			err := strictDecode([]byte(tc.raw), &v)
			if tc.wantCode == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatalf("expected error")
			}
			se := thingserr.AsStructured(err)
			if se.ErrorCode() != tc.wantCode {
				t.Errorf("code=%q want %q", se.ErrorCode(), tc.wantCode)
			}
		})
	}
}

func TestResolveSingularID(t *testing.T) {
	tests := []struct {
		name       string
		positional string
		fromLine   string
		usedAlready bool
		want       string
		wantErr    bool
	}{
		{name: "from_line", positional: "", fromLine: "abc", want: "abc"},
		{name: "from_positional", positional: "abc", fromLine: "", want: "abc"},
		{name: "neither_errors", wantErr: true},
		{name: "both_errors_mismatch", positional: "abc", fromLine: "def", wantErr: true},
		{name: "both_errors_match", positional: "abc", fromLine: "abc", wantErr: true},
		{name: "positional_with_used_errors", positional: "abc", usedAlready: true, wantErr: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			used := tc.usedAlready
			got, err := resolveSingularID(tc.positional, tc.fromLine, &used, "id")
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error")
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Errorf("got %q want %q", got, tc.want)
			}
		})
	}
}

func TestResolveEdgeEndpoints(t *testing.T) {
	tests := []struct {
		name              string
		ps, pt, fs, ft    string
		used              bool
		wantS, wantT      string
		wantErr           bool
	}{
		{name: "from_line", fs: "a", ft: "b", wantS: "a", wantT: "b"},
		{name: "from_positional", ps: "a", pt: "b", wantS: "a", wantT: "b"},
		{name: "neither_errors", wantErr: true},
		{name: "line_partial_errors", fs: "a", wantErr: true},
		{name: "both_supplied_errors", ps: "a", pt: "b", fs: "a", ft: "b", wantErr: true},
		{name: "positional_with_used_errors", ps: "a", pt: "b", used: true, wantErr: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			used := tc.used
			s, target, err := resolveEdgeEndpoints(tc.ps, tc.pt, tc.fs, tc.ft, &used)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error")
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if s != tc.wantS || target != tc.wantT {
				t.Errorf("got (%q,%q) want (%q,%q)", s, target, tc.wantS, tc.wantT)
			}
		})
	}
}
