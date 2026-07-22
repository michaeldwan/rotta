package prime

import (
	"encoding/json"
	"fmt"
)

// RetiredSkillNames lists skill names removed from manifest.json entirely
// (not just renamed to a things-* prefix — SkillNames covers that case).
// cmd/things prunes both the bare and things-<name> form of each entry
// unconditionally, so a dir from an older opencode install doesn't strand.
// Append here, never delete — a name keeps getting pruned forever once it's
// left the manifest.
var RetiredSkillNames = []string{"start-project"}

// SkillNames returns the bare skill names from the embedded manifest.json, in
// manifest order. cmd/things uses it to prune stale unprefixed opencode
// skill dirs without a separate hardcoded list.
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
