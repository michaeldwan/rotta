package thingserr_test

import (
	"errors"
	"fmt"
	"testing"

	"github.com/michaeldwan/things/internal/thingserr"

	"github.com/stretchr/testify/assert"
)

func TestAsStructuredDirect(t *testing.T) {
	err := &thingserr.NotFoundError{Kind: thingserr.KindThing, ID: "abc"}
	se := thingserr.AsStructured(err)
	assert.Equal(t, "not_found", se.ErrorCode())
	detail := se.ErrorDetail()
	assert.Equal(t, "thing", detail["kind"])
	assert.Equal(t, "abc", detail["id"])
}

func TestAsStructuredWrapped(t *testing.T) {
	inner := &thingserr.ValidationError{Field: "status", Message: "bad"}
	wrapped := fmt.Errorf("source: %w", inner)
	se := thingserr.AsStructured(wrapped)
	assert.Equal(t, "validation", se.ErrorCode())
}

func TestAsStructuredJoinedErrors(t *testing.T) {
	inner := &thingserr.CycleError{EdgeType: "child_of", SourceID: "a", TargetID: "b"}
	joined := errors.Join(fmt.Errorf("context"), inner)
	se := thingserr.AsStructured(joined)
	assert.Equal(t, "cycle", se.ErrorCode())
}

func TestAsStructuredFallsBackToInternal(t *testing.T) {
	bare := fmt.Errorf("something broke")
	se := thingserr.AsStructured(bare)
	assert.Equal(t, "internal", se.ErrorCode())
	assert.Equal(t, "something broke", se.Error())
}

func TestEdgeNotFoundError(t *testing.T) {
	err := &thingserr.EdgeNotFoundError{SourceID: "a", TargetID: "b", EdgeType: "child_of"}
	se := thingserr.AsStructured(err)
	assert.Equal(t, "not_found", se.ErrorCode())
	detail := se.ErrorDetail()
	assert.Equal(t, "edge", detail["kind"])
	assert.Equal(t, "a", detail["source_id"])
	assert.Equal(t, "b", detail["target_id"])
	assert.Equal(t, "child_of", detail["edge_type"])
}
