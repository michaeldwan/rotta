package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/thingserr"
)

// resolveCascade reconciles the --cascade flag with a per-line "cascade" field.
// The flag is a fallback only: it fills a line that omitted cascade, and a line
// that supplies cascade under the flag errors rather than resolving by
// precedence.
func TestResolveCascade(t *testing.T) {
	cases := []struct {
		name string
		flag bool
		line *bool
		want bool
		err  bool
	}{
		{name: "neither set defaults false", flag: false, line: nil, want: false},
		{name: "flag only cascades", flag: true, line: nil, want: true},
		{name: "line true only", flag: false, line: new(true), want: true},
		{name: "line false only", flag: false, line: new(false), want: false},
		{name: "flag plus line true errors", flag: true, line: new(true), err: true},
		{name: "flag plus line false errors", flag: true, line: new(false), err: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := resolveCascade(tc.flag, tc.line)
			if tc.err {
				var ve *thingserr.ValidationError
				require.ErrorAs(t, err, &ve)
				assert.Equal(t, "cascade", ve.Field)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}
