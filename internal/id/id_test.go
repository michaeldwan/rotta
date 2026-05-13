package id

import (
	"strings"
	"testing"
)

func TestNew(t *testing.T) {
	id := New()
	if id == "" {
		t.Fatal("New() returned empty string")
	}
	if id != strings.ToLower(id) {
		t.Errorf("New() = %q, want lowercase", id)
	}
	if len(id) != 26 {
		t.Errorf("len(New()) = %d, want 26", len(id))
	}
}

func TestNewMonotonic(t *testing.T) {
	a := New()
	b := New()
	if b <= a {
		t.Errorf("expected %q > %q (monotonically increasing)", b, a)
	}
}

func TestParse(t *testing.T) {
	original := New()

	// Lowercase round-trips.
	parsed, err := Parse(original)
	if err != nil {
		t.Fatalf("Parse(%q): %v", original, err)
	}
	if parsed != original {
		t.Errorf("Parse(%q) = %q, want %q", original, parsed, original)
	}

	// Uppercase round-trips to lowercase.
	parsed, err = Parse(strings.ToUpper(original))
	if err != nil {
		t.Fatalf("Parse(%q): %v", strings.ToUpper(original), err)
	}
	if parsed != original {
		t.Errorf("Parse(upper) = %q, want %q", parsed, original)
	}
}

func TestParseInvalid(t *testing.T) {
	_, err := Parse("not-a-ulid")
	if err == nil {
		t.Error("Parse(invalid) should return error")
	}
}
