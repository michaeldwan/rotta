package web

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"

	"github.com/michaeldwan/things/internal/db"
)

// Projects is the routing table behind /{owner}/{project}/mcp: the one owner
// this server answers to and each configured project name mapped to the scope
// ids it covers. It comes from config.json's owner and projects.
type Projects struct {
	Owner  string
	Scopes map[string][]string
}

// Project is the configured project a request path resolved to. Scopes is the
// project's whole scope set, in config order.
type Project struct {
	Owner  string
	Name   string
	Scopes []string
}

// Resolve maps a request's owner and project path segments to a configured
// project. A wrong owner or an unconfigured project name is an
// *UnknownProjectError that lists the configured projects.
func (p Projects) Resolve(owner, name string) (Project, error) {
	scopes, ok := p.Scopes[name]
	if owner != p.Owner || !ok {
		return Project{}, &UnknownProjectError{Owner: owner, Name: name, Configured: p.paths()}
	}
	return Project{Owner: owner, Name: name, Scopes: slices.Clone(scopes)}, nil
}

// names returns the configured project names, sorted.
func (p Projects) names() []string {
	names := make([]string, 0, len(p.Scopes))
	for name := range p.Scopes {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

// paths returns every configured project as owner/name, sorted.
func (p Projects) paths() []string {
	paths := p.names()
	for i, name := range paths {
		paths[i] = p.Owner + "/" + name
	}
	return paths
}

// UnknownProjectError is a /{owner}/{project} path that names no configured
// project. Configured lists the ones that exist, as owner/name.
type UnknownProjectError struct {
	Owner      string
	Name       string
	Configured []string
}

func (e *UnknownProjectError) Error() string {
	if len(e.Configured) == 0 {
		return fmt.Sprintf("no project %s/%s: no projects are configured (add them under \"projects\" in config.json)", e.Owner, e.Name)
	}
	return fmt.Sprintf("no project %s/%s (configured: %s)", e.Owner, e.Name, strings.Join(e.Configured, ", "))
}

func (e *UnknownProjectError) ErrorCode() string { return "not_found" }

func (e *UnknownProjectError) ErrorDetail() map[string]any {
	return map[string]any{"owner": e.Owner, "project": e.Name, "configured": e.Configured}
}

type projectKey struct{}

// ProjectFromContext returns the project a /{owner}/{project}/mcp request
// resolved to. The server resolves it on every request and hands the MCP handler
// (Options.MCP) a request whose context carries it; ok is false anywhere else.
func ProjectFromContext(ctx context.Context) (Project, bool) {
	p, ok := ctx.Value(projectKey{}).(Project)
	return p, ok
}

// handleProjectMCP serves /{owner}/{project}/mcp. It resolves the path to a
// configured project on each request, refusing an unknown one with 404, and
// passes the request to the MCP handler with the project in its context.
// Nothing is kept between requests.
func (s *Server) handleProjectMCP(w http.ResponseWriter, r *http.Request) {
	p, err := s.projects.Resolve(r.PathValue("owner"), r.PathValue("project"))
	if err != nil {
		writeError(w, err)
		return
	}
	r = r.WithContext(context.WithValue(r.Context(), projectKey{}, p))
	if s.mcp == nil {
		notServingMCP(w, r)
		return
	}
	s.mcp.ServeHTTP(w, r)
}

// notServingMCP answers a resolved project's MCP path while no MCP handler is
// configured: 501, naming the project the path resolved to.
func notServingMCP(w http.ResponseWriter, r *http.Request) {
	p, _ := ProjectFromContext(r.Context())
	writeJSON(w, http.StatusNotImplemented, map[string]any{
		"error":  fmt.Sprintf("MCP is not served yet for %s/%s", p.Owner, p.Name),
		"code":   "not_implemented",
		"detail": map[string]any{"owner": p.Owner, "project": p.Name, "scopes": p.Scopes},
	})
}

// announceProjects prints each configured project's MCP URL, then warns about
// any configured scope id no thing carries. That is usually a typo, which would
// give the project an empty graph and stamp its new things with a scope nothing
// else has. A project whose repo has no things yet warns too, harmlessly.
func (s *Server) announceProjects(ctx context.Context, url string) {
	names := s.projects.names()
	for _, name := range names {
		fmt.Fprintf(os.Stderr, "%s: MCP for %s/%s at %s/%s/%s/mcp\n", s.logPrefix(), s.projects.Owner, name, url, s.projects.Owner, name)
	}
	if err := s.warnUnusedScopes(ctx, names); err != nil {
		fmt.Fprintf(os.Stderr, "%s: checking project scopes: %s\n", s.logPrefix(), err)
	}
}

func (s *Server) warnUnusedScopes(ctx context.Context, names []string) error {
	if len(names) == 0 {
		return nil
	}
	conn, err := s.database.Conn(ctx)
	if err != nil {
		return err
	}
	defer s.database.Put(conn)
	for _, name := range names {
		for _, scope := range s.projects.Scopes[name] {
			found, err := db.HasScope(conn, scope)
			if err != nil {
				return err
			}
			if !found {
				fmt.Fprintf(os.Stderr, "%s: warning: project %s: no thing has scope %s\n", s.logPrefix(), name, scope)
			}
		}
	}
	return nil
}
