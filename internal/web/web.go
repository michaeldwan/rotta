// Package web is the server behind `things web` and `things serve`: the
// dashboard's JSON API (reads plus one write, the status change), the embedded
// SPA shell, and the /{owner}/{project}/mcp route that hands requests to the MCP
// server. It consumes internal/db: Go renders no HTML, only JSON; the SolidJS
// frontend is built by Vite and served from the embedded dist tree.
package web

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"golang.org/x/term"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
	webassets "github.com/michaeldwan/things/web"
)

// Server serves the JSON API, the embedded SPA and the MCP route over loopback.
type Server struct {
	database *db.DB

	// desiredPort is the loopback port Run tries to bind first; 0 means an
	// ephemeral port outright. New leaves it 0; Launch sets it to the
	// fixed/overridable port so a re-launch finds a known address.
	desiredPort int

	// fixedPort makes Run fail when desiredPort is held instead of falling back
	// to an ephemeral port (Options.FixedPort).
	fixedPort bool

	// lockPath is the per-DB lockfile Run writes on bind and removes on shutdown,
	// so a second launch can detect this server. "" leaves the server unmanaged —
	// it writes no lockfile. New leaves it ""; Launch sets it.
	lockPath string

	// cwdScopes is the scope set resolved from the server's launch cwd, used by the
	// canonical /thing/<id> redirect to prefer the cwd scope when a thing belongs to
	// several (resolveThingScope). Empty when launched outside any resolvable project
	// (or before Run) — the redirect then falls to a primary. Set once in Run before
	// Serve starts and never mutated after, so the concurrent request handlers read
	// it without a lock (goroutine happens-before).
	cwdScopes []string

	// projects routes /{owner}/{project}/mcp to a configured project's scope set,
	// and mcp serves the requests that resolve (nil answers 501). Both are set
	// before Run and never mutated after, like cwdScopes.
	projects Projects
	mcp      http.Handler

	// openBrowser opens a tab on the server once it binds (`things web`); false
	// serves without one (`things serve`, run under a process supervisor).
	openBrowser bool

	// mu guards baseCtx and boundAddr, both published by Run. baseCtx is the
	// server-lifetime context that backs the pinned data_version connection: that
	// connection's interrupt binds to the context of the call that first acquired
	// it, so the watermark read must use a context that outlives any one request.
	// boundAddr is the listener address, unknown until Run binds (the fixed port,
	// or an ephemeral one on fallback).
	mu        sync.Mutex
	baseCtx   context.Context
	boundAddr string
}

// New builds a Server backed by the given database.
func New(database *db.DB) *Server {
	// Default the base context to Background so handlers invoked before Run (in
	// tests that call handler() directly) have a valid context; Run replaces it.
	return &Server{database: database, baseCtx: context.Background()}
}

// ErrAlreadyRunning reports that Launch handed off to a server that was already
// serving this DB instead of starting one. The handoff is the right outcome for a
// person — they get a tab on the running server — but it is a failure for a
// script: a `stop the old one, start a new one` sequence whose stop silently
// missed would otherwise see exit 0 and believe it was looking at the new build.
// So Launch reports it as an error and `things web` exits non-zero, while still
// printing the friendly line and opening the tab. Taking over the port instead
// was the other option and is worse: it would let a second `things web` kill the
// server a person is using, in a tool whose whole job is not losing work.
var ErrAlreadyRunning = errors.New("web: a server is already running for this database")

// Options configures a Launch.
type Options struct {
	// OpenBrowser opens a tab on the server: the fresh one once it binds, or the
	// running one on a handoff. `things web` sets it; `things serve` doesn't.
	OpenBrowser bool
	// Projects routes /{owner}/{project}/mcp.
	Projects Projects
	// MCP serves /{owner}/{project}/mcp once the path resolves to a configured
	// project. The server resolves the project on every request and puts it in the
	// request's context (see ProjectFromContext); there is no per-client state.
	// Nil answers 501.
	MCP http.Handler
	// FixedPort refuses to start when the fixed/overridable port is held by
	// anything but a server on this database (that case is the handoff), instead
	// of falling back to an ephemeral port. `things serve` sets it: its clients
	// reach it at the port written in their config (an .mcp.json, say), so a
	// server on another port serves nobody. `things web` falls back, since it
	// prints and opens whatever URL it binds.
	FixedPort bool
}

// Launch is the front door for `things web` and `things serve`: it enforces one
// server per DB. If a live server already serves this DB (its lockfile names a
// running pid whose port answers), it opens a browser tab to that server at the
// cwd's scope (when opts.OpenBrowser) and returns ErrAlreadyRunning without
// starting a second one. Otherwise it configures a fresh server on the
// fixed/overridable port and runs it.
func Launch(ctx context.Context, database *db.DB, dbPath string, opts Options) error {
	lp := lockPath(dbPath)
	if info, ok := liveServer(lp); ok {
		if opts.OpenBrowser {
			url := fmt.Sprintf("http://127.0.0.1:%d%s", info.Port, scopePathForCwd(cwdScopes()))
			fmt.Fprintf(os.Stderr, "things web already running (pid %d) on http://127.0.0.1:%d — opening a tab, not starting a second server\n", info.PID, info.Port)
			openInBrowser(url)
		} else {
			fmt.Fprintf(os.Stderr, "things serve: a server is already running for this database (pid %d) on http://127.0.0.1:%d — not starting a second one\n", info.PID, info.Port)
		}
		return ErrAlreadyRunning
	}
	s := New(database)
	s.desiredPort = resolveDesiredPort()
	s.fixedPort = opts.FixedPort
	s.lockPath = lp
	s.projects = opts.Projects
	s.mcp = opts.MCP
	s.openBrowser = opts.OpenBrowser
	return s.Run(ctx)
}

// logPrefix names the command in the server's stderr lines.
func (s *Server) logPrefix() string {
	if s.openBrowser {
		return "things web"
	}
	return "things serve"
}

// Run binds 127.0.0.1 (the desired port; ephemeral when 0, or when the desired
// port is held unless fixedPort, which fails instead), writes the lockfile,
// prints and opens the URL, and serves until ctx is canceled (Ctrl-C), then
// shuts down cleanly and removes the lockfile.
func (s *Server) Run(ctx context.Context) error {
	ln, fellBack, err := bindLoopback(s.desiredPort, !s.fixedPort)
	if err != nil {
		return fmt.Errorf("%s: %w", s.logPrefix(), err)
	}
	// bindLoopback only ever listens on tcp, so the address is always a *net.TCPAddr;
	// hoist it once for the port (lockfile) and string form (boundAddr, url).
	addr := ln.Addr().(*net.TCPAddr)
	if fellBack {
		fmt.Fprintf(os.Stderr, "%s: port %d is held by another process — using %s instead\n",
			s.logPrefix(), s.desiredPort, addr)
	}

	// Resolve the launch cwd's scope set best-effort, here at launch (not in New),
	// so the construction path stays free of a git subprocess — handler-only tests
	// don't fork git. It steers which scope a multi-scope /thing/<id> redirect lands
	// in and which scope the launch opens the browser to; an unresolvable cwd
	// (launched outside a project) is fine — the redirect falls back to a
	// deterministic primary and the launch opens the all-scopes root. Set before
	// Serve starts, so the concurrent request handlers that read it see it
	// (goroutine happens-before).
	s.cwdScopes = cwdScopes()

	s.mu.Lock()
	s.baseCtx = ctx
	s.boundAddr = addr.String()
	s.mu.Unlock()

	// Record this server in the per-DB lockfile so a second launch detects it and
	// hands off instead of starting a rival; removed on clean shutdown below. A
	// write failure is non-fatal — the server still serves, we just lose the
	// single-server guarantee, so warn rather than abort.
	//
	// Two simultaneous cold starts can still both get here (each saw no live
	// server before binding): one wins the fixed port, the other falls back to an
	// ephemeral one, and the later writer's lock wins. Both serve the same DB
	// correctly; the lock just names one of them. (Under `things serve` the loser
	// fails to bind and exits instead.) The race is narrow (concurrent
	// launches) and harmless to data, so it's accepted rather than serialized.
	// removeLockIfOwned makes the cleanup safe under that race: a server deletes
	// the lock only while it still names itself, so the loser's shutdown can't
	// remove the winner's lock.
	if s.lockPath != "" {
		if err := writeLock(s.lockPath, lockInfo{PID: os.Getpid(), Port: addr.Port}); err != nil {
			fmt.Fprintf(os.Stderr, "%s: lockfile: %s\n", s.logPrefix(), err)
		} else {
			defer removeLockIfOwned(s.lockPath)
		}
	}

	url := "http://" + addr.String()
	// ReadHeaderTimeout bounds the header read so a stalled client can't hold a
	// connection open indefinitely. The exposure is minimal on a loopback-only
	// server, but the bound is free and keeps the gosec slow-loris check quiet.
	srv := &http.Server{Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second}

	serveErr := make(chan error, 1)
	go func() {
		serveErr <- srv.Serve(ln)
	}()

	fmt.Fprintf(os.Stderr, "%s listening on %s\n", s.logPrefix(), url)
	s.announceProjects(ctx, url)
	// Open the browser to the cwd's scope so the launch lands where the user is
	// working, not the all-scopes root (scopePathForCwd falls back to "/"). url
	// carries no trailing slash and the scope path leads with one, so they join
	// directly.
	if s.openBrowser {
		openInBrowser(url + scopePathForCwd(s.cwdScopes))
	}

	select {
	case <-ctx.Done():
		// Clean shutdown on Ctrl-C: stop accepting and drain in-flight requests.
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("web: shutdown: %w", err)
		}
		return nil
	case err := <-serveErr:
		// Serve always returns a non-nil error; ErrServerClosed means a clean stop.
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return fmt.Errorf("web: serve: %w", err)
	}
}

// cwdScopes resolves the launch cwd's scope set, or nil when the cwd is outside
// any resolvable project.
func cwdScopes() []string {
	if r, err := project.Resolve(project.Env{}); err == nil {
		return r.IDs()
	}
	return nil
}

// openInBrowser opens url unless stdout is not a terminal (CI, tests, pipes),
// where there's no human session to hand a tab to and spawning `open` is noise.
// The URL is always printed to stderr by the caller, so a real session can open
// it manually.
func openInBrowser(url string) {
	if term.IsTerminal(int(os.Stdout.Fd())) {
		openBrowser(url)
	}
}

// addr returns the listener address once Run has bound, or "" before then.
func (s *Server) addr() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.boundAddr
}

// baseContext returns the server-lifetime context (see Server.mu).
func (s *Server) baseContext() context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.baseCtx
}

// handler routes /api/... to the dashboard's JSON API and everything else to
// /{owner}/{project}/mcp or, failing that, the SPA. The API gets its own mux
// because ServeMux refuses to hold /{owner}/{project}/mcp beside
// GET /api/things/{id}: both match /api/things/mcp and neither is more specific.
// Splitting on the first segment first settles that /api/things/mcp is a thing
// lookup, which is also why "api" can't be an owner (see config.ResolveOwner).
func (s *Server) handler() http.Handler {
	app := s.appHandler()
	projects := http.NewServeMux()
	projects.HandleFunc("/{owner}/{project}/mcp", s.handleProjectMCP)
	projects.Handle("/", app)
	return s.guardHost(guardWrites(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			app.ServeHTTP(w, r)
			return
		}
		projects.ServeHTTP(w, r)
	})))
}

// appHandler serves the dashboard: the JSON API and the SPA.
func (s *Server) appHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/forest", s.handleForest)
	mux.HandleFunc("GET /api/search", s.handleSearch)
	mux.HandleFunc("GET /api/things/{id}", s.handleThing)
	mux.HandleFunc("GET /api/things/{id}/scope", s.handleThingScope)
	mux.HandleFunc("POST /api/things/{id}/status", s.handleStatusWrite)
	mux.HandleFunc("GET /api/meta", s.handleMeta)
	mux.HandleFunc("GET /api/version", s.handleVersion)
	// Anything not under /api/ serves the embedded SPA, with a deep-link fallback
	// to index.html so the client router's URLs (/scope/…, /thing/…) cold-load.
	mux.Handle("/", s.spaHandler())
	return mux
}

// guardHost rejects requests whose Host header isn't loopback — a DNS-rebinding
// defense for a server bound to a fixed, known port (7717 by default). A page on
// a malicious origin can point a DNS name at 127.0.0.1 and script requests to it;
// the browser sends that name in the Host header, so pinning Host to
// localhost / 127.0.0.1 / [::1] (with or without a port) or the bound address
// itself drops the rebound request with 403. Before Run binds, boundAddr is empty
// — there is nothing bound to defend (handler-only tests) — so the guard is
// skipped.
func (s *Server) guardHost(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if boundAddr := s.addr(); boundAddr == "" || hostIsLoopback(r.Host, boundAddr) {
			next.ServeHTTP(w, r)
			return
		}
		http.Error(w, "forbidden: host not allowed", http.StatusForbidden)
	})
}

// guardWrites refuses a write (any method but GET, HEAD and OPTIONS) that a
// browser sent from another origin, and a write whose body isn't JSON. Both
// writes the server takes, the status endpoint and /{owner}/{project}/mcp, go
// through it.
//
// guardHost doesn't cover this: a page on another site that targets
// http://127.0.0.1:7717/ directly sends a loopback Host. A <form
// enctype="text/plain"> needs no CORS preflight, so without this the browser
// delivers it. http.CrossOriginProtection refuses the request when
// Sec-Fetch-Site names another site or, from a browser too old to send that,
// when Origin doesn't match Host. A request with neither header (curl, an MCP
// client) isn't from a browser page and passes. Under `mise run web-dev` the
// vite proxy rewrites Host to this server but passes the page's Origin
// (http://localhost:5173) through; the browser sends Sec-Fetch-Site:
// same-origin for those requests, which passes before Origin is compared.
//
// Requiring application/json also keeps a form from writing, since a browser
// only sends that content type cross-origin after a preflight this server never
// answers. A DELETE with no body is exempt from the content type (a form can't
// send DELETE), so a 2025-11-25 MCP client can end its session.
func guardWrites(next http.Handler) http.Handler {
	cop := http.NewCrossOriginProtection()
	cop.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "cross-origin write refused: the request came from a page on another site",
			"code":  "cross_origin",
		})
	}))
	return cop.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet, r.Method == http.MethodHead, r.Method == http.MethodOptions:
		case r.Method == http.MethodDelete && r.ContentLength == 0:
			// A 2025-11-25 MCP client ends its session with a DELETE that carries
			// no body and so no Content-Type. With no body there is nothing for a
			// content type to describe; the cross-origin check above still ran.
		default:
			if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
				writeJSON(w, http.StatusUnsupportedMediaType, map[string]any{
					"error": "a write needs Content-Type: application/json",
					"code":  "unsupported_media_type",
				})
				return
			}
		}
		next.ServeHTTP(w, r)
	}))
}

// hostIsLoopback reports whether a request's Host header names the loopback
// interface: the bound address verbatim, or a loopback hostname (localhost,
// 127.0.0.1, ::1) with or without a port.
func hostIsLoopback(host, boundAddr string) bool {
	if host == boundAddr {
		return true
	}
	h := host
	if hostOnly, _, err := net.SplitHostPort(host); err == nil {
		h = hostOnly
	}
	switch h {
	case "localhost", "127.0.0.1", "::1":
		return true
	default:
		return false
	}
}

// spaHandler serves the embedded SPA. A request for a real built asset is served
// as-is; anything else falls back to index.html so a cold load (or refresh) of a
// client-router URL — /scope/<id>/thing/<id>, /thing/<id> — boots the SPA, which
// then resolves the route. http.FileServerFS alone would 404 those deep links.
func (s *Server) spaHandler() http.Handler {
	dist, err := fs.Sub(webassets.FS, "dist")
	if err != nil {
		// fs.Sub only fails on a malformed path, which is the compile-time
		// constant "dist" here, so a failure means the embed itself is broken.
		panic("web: dist embed: " + err.Error())
	}
	fileServer := http.FileServerFS(dist)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// fs paths are slash-rooted and relative; an embed FS rejects "" and any
		// path with "..", so a non-asset request (including a deep link) misses the
		// Stat and falls through to the shell.
		name := strings.TrimPrefix(r.URL.Path, "/")
		if name != "" {
			if info, statErr := fs.Stat(dist, name); statErr == nil && !info.IsDir() {
				fileServer.ServeHTTP(w, r)
				return
			}
		}
		// Not a built asset — serve the SPA shell so the client router takes over.
		r.URL.Path = "/"
		fileServer.ServeHTTP(w, r)
	})
}
