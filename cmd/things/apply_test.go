package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestResolveRef(t *testing.T) {
	a := &applier{refs: map[string]string{"$plan": "01abc"}}

	t.Run("literal id passes through untouched", func(t *testing.T) {
		got, err := a.resolveRef("01ktw7k1ntjekj2qfyw8gdj8ap")
		require.NoError(t, err)
		assert.Equal(t, "01ktw7k1ntjekj2qfyw8gdj8ap", got)
	})

	t.Run("declared ref substitutes the real id", func(t *testing.T) {
		got, err := a.resolveRef("$plan")
		require.NoError(t, err)
		assert.Equal(t, "01abc", got)
	})

	t.Run("undeclared ref errors", func(t *testing.T) {
		_, err := a.resolveRef("$nope")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "unknown ref")
		assert.Contains(t, err.Error(), "forward-only")
	})
}

func TestValidateRefName(t *testing.T) {
	t.Run("rejects a name without the dollar sigil", func(t *testing.T) {
		a := &applier{refs: map[string]string{}}
		err := a.validateRefName("plan")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "must start with '$'")
	})

	t.Run("rejects a bare dollar with no handle", func(t *testing.T) {
		a := &applier{refs: map[string]string{}}
		err := a.validateRefName("$")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "must name a handle")
	})

	t.Run("rejects a re-declared ref", func(t *testing.T) {
		a := &applier{refs: map[string]string{"$dup": "01x"}}
		err := a.validateRefName("$dup")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "already declared")
	})

	t.Run("accepts a fresh, well-formed ref", func(t *testing.T) {
		a := &applier{refs: map[string]string{}}
		require.NoError(t, a.validateRefName("$fresh"))
	})
}

func TestApplyLineErr(t *testing.T) {
	inner := assert.AnError

	t.Run("names the op position and tag", func(t *testing.T) {
		err := applyLineErr(3, "link", inner)
		assert.Contains(t, err.Error(), "op 3 (\"link\")")
		assert.ErrorIs(t, err, inner)
	})

	t.Run("omits the tag when unknown", func(t *testing.T) {
		err := applyLineErr(1, "", inner)
		assert.Contains(t, err.Error(), "op 1:")
		assert.NotContains(t, err.Error(), "(")
		assert.ErrorIs(t, err, inner)
	})
}
