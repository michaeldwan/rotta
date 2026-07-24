package main

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
		wantErrIs   error    // errors.Is target; nil = no error
		wantErrCode string   // thingserr structured error code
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
			name:        "non_json_input_is_hard_error",
			input:       reader("not json\n"),
			wantErrCode: "invalid_json",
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
		{
			name:       "pretty_printed_single_object",
			input:      reader("{\n  \"title\": \"hello\"\n}\n"),
			wantStdout: []string{`"title":"hello"`},
		},
		{
			name:       "pretty_printed_multiple_objects",
			input:      reader("{\n  \"a\": 1\n}\n{\n  \"a\": 2\n}\n"),
			wantStdout: []string{`"a":1`, `"a":2`},
		},
		{
			name:       "pretty_printed_mixed_with_minified",
			input:      reader("{\"a\":1}\n{\n  \"a\": 2\n}\n{\"a\":3}\n"),
			wantStdout: []string{`"a":1`, `"a":2`, `"a":3`},
		},
		{
			name:       "deeply_nested_pretty_printed",
			input:      reader("{\n  \"title\": \"x\",\n  \"nested\": {\n    \"key\": \"val\"\n  }\n}\n"),
			wantStdout: []string{`"title":"x"`, `"key":"val"`},
		},
		{
			name:        "truncated_json_is_hard_error",
			input:       reader(`{"a":1`),
			wantErrCode: "invalid_json",
		},
		{
			name:        "trailing_garbage_after_valid_object",
			input:       reader("{\"a\":1}\ntrash\n"),
			wantErrCode: "invalid_json",
			wantStdout:  []string{`"a":1`}, // first object flushed before error
		},
		{
			name:        "parse_error_mid_stream_is_hard_error",
			input:       reader("{\"a\":1}\n{\"a\":2}\nnot json\n"),
			wantErrCode: "invalid_json",
			wantStdout:  []string{`"a":1`, `"a":2`}, // flushed before error
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			err := runStream(tc.input, &buf, "test", echoLine)

			switch {
			case tc.wantErrIs != nil:
				require.ErrorIs(t, err, tc.wantErrIs)
			case tc.wantErrCode != "":
				require.Error(t, err, "expected error with code %q", tc.wantErrCode)
				assert.Equal(t, tc.wantErrCode, thingserr.AsStructured(err).ErrorCode())
			default:
				require.NoError(t, err)
			}

			out := buf.String()
			for _, want := range tc.wantStdout {
				assert.Contains(t, out, want)
			}
			for _, no := range tc.notStdout {
				assert.NotContains(t, out, no)
			}
		})
	}
}

func TestRunStreamDoesNotEscapeHTML(t *testing.T) {
	var buf bytes.Buffer
	require.NoError(t, runStream(reader(`{"value":"<&>"}`), &buf, "test", echoLine))
	assert.Equal(t, "{\"value\":\"<&>\"}\n", buf.String())
}

func TestRunStreamCountsValues(t *testing.T) {
	// N input JSON values → N output lines (positional alignment).
	t.Run("minified_jsonl", func(t *testing.T) {
		var buf bytes.Buffer
		in := reader(strings.Repeat(`{"k":"v"}`+"\n", 5))
		require.NoError(t, runStream(in, &buf, "test", echoLine))
		assert.Equal(t, 5, strings.Count(buf.String(), "\n"), "output:\n%s", buf.String())
	})
	t.Run("pretty_printed", func(t *testing.T) {
		var buf bytes.Buffer
		// 3 pretty-printed objects spanning multiple physical lines each.
		in := reader("{\n  \"k\": \"a\"\n}\n{\n  \"k\": \"b\"\n}\n{\n  \"k\": \"c\"\n}\n")
		require.NoError(t, runStream(in, &buf, "test", echoLine))
		assert.Equal(t, 3, strings.Count(buf.String(), "\n"), "output:\n%s", buf.String())
	})
}

func TestStrictDecode(t *testing.T) {
	tests := []struct {
		name     string
		raw      string
		wantCode string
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
				require.NoError(t, err)
				return
			}
			require.Error(t, err)
			assert.Equal(t, tc.wantCode, thingserr.AsStructured(err).ErrorCode())
		})
	}
}

func TestResolveSingularID(t *testing.T) {
	tests := []struct {
		name        string
		positional  string
		fromLine    string
		usedAlready bool
		want        string
		wantErr     bool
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
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestResolveEdgeEndpoints(t *testing.T) {
	tests := []struct {
		name           string
		ps, pt, fs, ft string
		used           bool
		wantS, wantT   string
		wantErr        bool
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
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.wantS, s)
			assert.Equal(t, tc.wantT, target)
		})
	}
}
