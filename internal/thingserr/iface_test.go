package thingserr_test

import (
	"errors"
	"fmt"
	"testing"

	"github.com/michaeldwan/things/internal/thingserr"
)

func TestAsStructuredDirect(t *testing.T) {
	err := &thingserr.NotFoundError{Kind: thingserr.KindThing, ID: "abc"}
	se := thingserr.AsStructured(err)
	if se.ErrorCode() != "not_found" {
		t.Errorf("code = %q, want not_found", se.ErrorCode())
	}
	detail := se.ErrorDetail()
	if detail["kind"] != "thing" || detail["id"] != "abc" {
		t.Errorf("detail = %v, want kind=thing id=abc", detail)
	}
}

func TestAsStructuredWrapped(t *testing.T) {
	inner := &thingserr.ValidationError{Field: "status", Message: "bad"}
	wrapped := fmt.Errorf("source: %w", inner)
	se := thingserr.AsStructured(wrapped)
	if se.ErrorCode() != "validation" {
		t.Errorf("code = %q, want validation", se.ErrorCode())
	}
}

func TestAsStructuredJoinedErrors(t *testing.T) {
	inner := &thingserr.CycleError{EdgeType: "child_of", SourceID: "a", TargetID: "b"}
	joined := errors.Join(fmt.Errorf("context"), inner)
	se := thingserr.AsStructured(joined)
	if se.ErrorCode() != "cycle" {
		t.Errorf("code = %q, want cycle", se.ErrorCode())
	}
}

func TestAsStructuredFallsBackToInternal(t *testing.T) {
	bare := fmt.Errorf("something broke")
	se := thingserr.AsStructured(bare)
	if se.ErrorCode() != "internal" {
		t.Errorf("code = %q, want internal", se.ErrorCode())
	}
	if se.Error() != "something broke" {
		t.Errorf("message = %q, want 'something broke'", se.Error())
	}
}

func TestEdgeNotFoundError(t *testing.T) {
	err := &thingserr.EdgeNotFoundError{SourceID: "a", TargetID: "b", EdgeType: "child_of"}
	se := thingserr.AsStructured(err)
	if se.ErrorCode() != "not_found" {
		t.Errorf("code = %q, want not_found", se.ErrorCode())
	}
	detail := se.ErrorDetail()
	if detail["kind"] != "edge" {
		t.Errorf("detail[kind] = %v, want edge", detail["kind"])
	}
	if detail["source_id"] != "a" || detail["target_id"] != "b" || detail["edge_type"] != "child_of" {
		t.Errorf("detail = %v, want source/target/type fields", detail)
	}
}
