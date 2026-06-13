package main

import (
	"encoding/json"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
)

// stampProvenanceScope merges detected provenance into a create payload's
// properties and stamps the resolved project into scope when the caller didn't
// supply one. The policy is load-bearing and shared by every create surface
// (`new`, `apply` op=new, `comment`): a caller-supplied key always wins, and an
// unresolved project is a loud failure (resolveErr) rather than a guess. Kept
// in one place so the three surfaces can't drift.
func stampProvenanceScope(params *db.CreateParams, prov map[string]json.RawMessage, resolved project.Resolution, resolveErr error) error {
	if params.Properties == nil {
		params.Properties = make(map[string]json.RawMessage, len(prov)+1)
	}
	for k, v := range prov {
		if _, set := params.Properties[k]; !set {
			params.Properties[k] = v
		}
	}
	if _, set := params.Properties["scope"]; !set {
		if resolveErr != nil {
			return resolveErr
		}
		params.Properties["scope"], _ = json.Marshal([]string{resolved.Project})
	}
	return nil
}
