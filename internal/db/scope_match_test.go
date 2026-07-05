package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// scopeMatch evaluates things_scope_match(pattern, value) through a real
// connection, exercising the scalar exactly as the scoped export does.
func scopeMatch(t *testing.T, conn *sqlite.Conn, pattern, value string) (int64, error) {
	t.Helper()
	var got int64
	err := QueryRow(conn, "SELECT things_scope_match(?, ?)", func(stmt *sqlite.Stmt) error {
		got = stmt.ColumnInt64(0)
		return nil
	}, pattern, value)
	return got, err
}

func TestScopeMatch(t *testing.T) {
	_, conn := connForTest(t)

	cases := []struct {
		name    string
		pattern string
		value   string
		want    int64
	}{
		// `*` is segment-bounded: matches within a segment, never across `/`.
		{"star matches one segment", "git:github.com/work/*", "git:github.com/work/api", 1},
		{"star does not cross slash", "git:github.com/work/*", "git:github.com/work/team/api", 0},
		{"star different segment excluded", "git:github.com/work/*", "git:github.com/personal/x", 0},

		// A literal (no metacharacters) is an exact match — backward compatible.
		{"literal exact match", "git:github.com/work/api", "git:github.com/work/api", 1},
		{"literal non-match", "git:github.com/work/api", "git:github.com/work/apix", 0},

		// `?` matches exactly one non-`/` char.
		{"question matches one char", "git:github.com/work/a?i", "git:github.com/work/aXi", 1},
		{"question needs exactly one", "git:github.com/work/a?i", "git:github.com/work/ai", 0},
		{"question does not cross slash", "git:github.com/work?api", "git:github.com/work/api", 0},

		// Brackets and backslash are matched literally, not as path.Match
		// metacharacters — a scope from a path or project name (`[Draft]`, `a\b`)
		// must still match itself exactly, the same as before wildcards existed.
		{"literal brackets match self", "git:a/[Draft]", "git:a/[Draft]", 1},
		{"literal brackets not a class", "git:a/[Draft]", "git:a/D", 0},
		{"literal backslash matches self", `git:a\b`, `git:a\b`, 1},
		{"literal backslash not an escape", `git:a\b`, "git:ab", 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := scopeMatch(t, conn, tc.pattern, tc.value)
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}

// An unclosed `[` is not a pattern error — only `*`/`?` are wildcards, so the
// bracket is a literal. A scope containing one matches itself and nothing else,
// with no ErrBadPattern surfacing (the scalar escapes it before path.Match).
func TestScopeMatchUnclosedBracketIsLiteral(t *testing.T) {
	_, conn := connForTest(t)

	got, err := scopeMatch(t, conn, "git:github.com/work/[", "git:github.com/work/[")
	require.NoError(t, err)
	assert.Equal(t, int64(1), got, "unclosed [ is a literal, matches itself")

	got, err = scopeMatch(t, conn, "git:github.com/work/[", "git:github.com/work/api")
	require.NoError(t, err)
	assert.Equal(t, int64(0), got, "literal [ does not match other values")
}
