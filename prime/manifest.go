package prime

import (
	"encoding/json"
	"fmt"
)

// SkillNames returns the bare skill names from the embedded manifest.json, in
// manifest order. cmd/things reads it to prune retired opencode skill entries
// (the unprefixed legacy names) so the prune list can't drift from the shipped
// manifest. It lives here, beside the embedded manifest, the same way Topics does.
func SkillNames() ([]string, error) {
	data, err := FS.ReadFile("manifest.json")
	if err != nil {
		return nil, fmt.Errorf("reading embedded manifest: %w", err)
	}
	var m struct {
		Skills []struct {
			Name string `json:"name"`
		} `json:"skills"`
	}
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("parsing embedded manifest: %w", err)
	}
	names := make([]string, len(m.Skills))
	for i, s := range m.Skills {
		names[i] = s.Name
	}
	return names, nil
}
