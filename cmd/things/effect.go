package main

import (
	"encoding/json"

	"github.com/michaeldwan/things/internal/db"
)

// opResult is the uniform value every op resolver returns: the primary record
// (a db.Thing for new/update/delete, a db.Edge for link/unlink) plus its flat
// effects list, which only the thing mutations populate. It is the write engine's return type — apply's batch loop and
// the singular commands consume it identically through emitOpResult, so no
// transport re-derives the project→emit step. The effects list itself
// (db.Effect, db.EffectsFromClosure) lives in internal/db so internal/web's
// status-write handler can build the same effects list without importing this
// package.
type opResult struct {
	record  any
	effects []db.Effect
}

// emitOpResult writes one engine result, projecting the record through the
// selector its type calls for — a db.Edge through sels.edge, everything else
// through sels.thing. This is the single emit path both apply and the singular
// commands route their results through. Returns true iff a line error was
// written, so callers can track a failed count and exit non-zero.
func emitOpResult(enc *json.Encoder, res opResult, sels applySelectors, raw []byte) bool {
	sel := sels.thing
	if _, ok := res.record.(db.Edge); ok {
		sel = sels.edge
	}
	return emitResult(enc, res.record, res.effects, sel, raw)
}
