package main

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/thingserr"
)

// projectFlags is embedded in commands that honor the query-time project
// boundary (list, ready, tree). The default — neither flag — resolves the
// active project and filters to it. The flags are the two escape hatches.
//
// This is a distinct axis from ready's target args: --project selects which
// scope facet you are working in (a default filter on every query); ready
// targets narrow to a thing's completion closure within that. They compose.
type projectFlags struct {
	Project     string `help:"Filter to this project (scope facet) instead of the auto-resolved one. Accepts a git remote in any form or a canonical id." placeholder:"<id>"`
	AllProjects bool   `help:"Do not filter by project — list across every project in the database." name:"all-projects"`
}

// scope returns the scope-facet values to filter on: nil means no filter
// (all-projects). An explicit --project is normalized like a remote so the
// ssh/https/scp forms of a repo all resolve to one id. With neither flag, the
// active project is resolved (THINGS_PROJECT → .things.toml → git remote) and a
// failure is surfaced loudly rather than silently widening the query.
func (f projectFlags) scope() ([]string, error) {
	if f.AllProjects && f.Project != "" {
		return nil, &thingserr.ValidationError{
			Field:   "project",
			Message: "--project and --all-projects are mutually exclusive",
		}
	}
	if f.AllProjects {
		return nil, nil
	}
	if f.Project != "" {
		return []string{project.NormalizeRemote(f.Project)}, nil
	}
	r, err := project.Resolve(project.Env{})
	if err != nil {
		return nil, err
	}
	return []string{r.Project}, nil
}

// guardProjectBoundary enforces the project boundary on a rooted view (tree):
// the root must belong to the active project. Descendants are not filtered — a
// tree is a coherent unit — so the boundary is a guard on the root, not a
// filter on the walk. A nil scope (--all-projects) disables the guard.
func guardProjectBoundary(root db.Thing, scope []string) error {
	if scope == nil {
		return nil
	}
	var rootScope []string
	if raw, ok := root.Properties["scope"]; ok {
		_ = json.Unmarshal(raw, &rootScope)
	}
	for _, s := range scope {
		if slices.Contains(rootScope, s) {
			return nil
		}
	}
	return &thingserr.ValidationError{
		Field: "project",
		Message: "root " + root.ID + " is not in the active project (" + strings.Join(scope, ", ") +
			"); pass --project <id> to target its project or --all-projects to ignore the boundary",
	}
}
