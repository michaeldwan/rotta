package main

import (
	"encoding/json"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
)

// stampProvenanceScope merges detected provenance into a create payload's
// properties and stamps the resolved project's typed scopes onto the payload's
// Scopes (the things.scopes column) when the caller didn't supply any. The
// policy is load-bearing and shared by the thing-create surfaces (`new`, `apply`
// op=new): a caller-supplied scope set always wins, and an unresolved project is
// a loud failure (resolveErr) rather than a guess. Kept in one place so the
// surfaces can't drift.
func stampProvenanceScope(params *db.CreateParams, prov map[string]json.RawMessage, resolved project.Resolution, resolveErr error) error {
	if params.Properties == nil {
		params.Properties = make(map[string]json.RawMessage, len(prov))
	}
	for k, v := range prov {
		if _, set := params.Properties[k]; !set {
			params.Properties[k] = v
		}
	}
	if len(params.Scopes) == 0 {
		if resolveErr != nil {
			return resolveErr
		}
		params.Scopes = resolved.IDs()
	}
	return nil
}
