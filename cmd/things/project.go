package main

import (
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
// scope you are working in (a default filter on every query); ready
// targets narrow to a thing's completion closure within that. They compose.
type projectFlags struct {
	Project     string `help:"Filter to this scope instead of the auto-resolved one. Accepts a git remote in any form, a bare project name, or a typed kind:value id (git:/project:/path:)." placeholder:"<id>"`
	AllProjects bool   `help:"Do not filter by project — list across every project in the database." name:"all-projects"`
}

// scope returns the scope values to filter on: nil means no filter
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
		// A value already in kind:value form (the shape the tool prints) is taken
		// as-is; a bare value is normalized like a remote and classified, so the
		// flag and the auto-resolved boundary speak the same typed id.
		if s, ok := project.ParseID(f.Project); ok {
			return []string{s.ID()}, nil
		}
		return []string{project.Classify(project.NormalizeRemote(f.Project)).ID()}, nil
	}
	r, err := project.Resolve(project.Env{})
	if err != nil {
		return nil, err
	}
	return r.IDs(), nil
}

// guardProjectBoundary enforces the project boundary on a rooted view (tree):
// the root must belong to the active project. Descendants are not filtered — a
// tree is a coherent unit — so the boundary is a guard on the root, not a
// filter on the walk. A nil scope (--all-projects) disables the guard.
func guardProjectBoundary(root db.Thing, scope []string) error {
	if scope == nil {
		return nil
	}
	for _, s := range scope {
		if slices.Contains(root.Scopes, s) {
			return nil
		}
	}
	return &thingserr.ValidationError{
		Field: "project",
		Message: "root " + root.ID + " is not in the active project (" + strings.Join(scope, ", ") +
			"); pass --project <id> to target its project or --all-projects to ignore the boundary",
	}
}
