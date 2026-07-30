// Package web is the read-only JSON API and embedded SPA shell for things
// (`things web`). It is a peer to internal/tui, consuming internal/db: Go
// renders no HTML, only JSON; the SolidJS frontend is built by Vite and served
// from the embedded dist tree.
package web

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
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

// Server serves the JSON read API and the embedded SPA over loopback.
type Server struct {
	database *db.DB

	// desiredPort is the loopback port Run tries to bind first; 0 means an
	// ephemeral port outright. New leaves it 0; Launch sets it to the
	// fixed/overridable port so a re-launch finds a known address.
	desiredPort int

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

// Launch is the front door for `things web`: it enforces one server per DB. If a
// live server already serves this DB (its lockfile names a running pid whose
// port answers), it opens a browser tab to that server at the cwd's scope and
// returns ErrAlreadyRunning without starting a second one. Otherwise it
// configures a fresh server on the fixed/overridable port and runs it.
func Launch(ctx context.Context, database *db.DB, dbPath string) error {
	lp := lockPath(dbPath)
	if info, ok := liveServer(lp); ok {
		url := fmt.Sprintf("http://127.0.0.1:%d%s", info.Port, scopePathForCwd(cwdScopes()))
		fmt.Fprintf(os.Stderr, "things web already running (pid %d) on http://127.0.0.1:%d — opening a tab, not starting a second server\n", info.PID, info.Port)
		openInBrowser(url)
		return ErrAlreadyRunning
	}
	s := New(database)
	s.desiredPort = resolveDesiredPort()
	s.lockPath = lp
	return s.Run(ctx)
}

// Run binds 127.0.0.1 (the desired port, ephemeral on conflict or when 0),
// writes the lockfile, prints and opens the URL, and serves until ctx is
// canceled (Ctrl-C), then shuts down cleanly and removes the lockfile. It
// mirrors `things tui`: foreground, loopback-only, Ctrl-C to stop.
func (s *Server) Run(ctx context.Context) error {
	ln, fellBack, err := bindLoopback(s.desiredPort)
	if err != nil {
		return err
	}
	// bindLoopback only ever listens on tcp, so the address is always a *net.TCPAddr;
	// hoist it once for the port (lockfile) and string form (boundAddr, url).
	addr := ln.Addr().(*net.TCPAddr)
	if fellBack {
		fmt.Fprintf(os.Stderr, "things web: port %d is held by another process — using %s instead\n",
			s.desiredPort, addr)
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
	// correctly; the lock just names one of them. The race is narrow (concurrent
	// launches) and harmless to data, so it's accepted rather than serialized.
	// removeLockIfOwned makes the cleanup safe under that race: a server deletes
	// the lock only while it still names itself, so the loser's shutdown can't
	// remove the winner's lock.
	if s.lockPath != "" {
		if err := writeLock(s.lockPath, lockInfo{PID: os.Getpid(), Port: addr.Port}); err != nil {
			fmt.Fprintf(os.Stderr, "things web: lockfile: %s\n", err)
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

	fmt.Fprintf(os.Stderr, "things web listening on %s\n", url)
	// Open the browser to the cwd's scope so the launch lands where the user is
	// working, not the all-scopes root (scopePathForCwd falls back to "/"). url
	// carries no trailing slash and the scope path leads with one, so they join
	// directly.
	openInBrowser(url + scopePathForCwd(s.cwdScopes))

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

func (s *Server) handler() http.Handler {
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
	return s.guardHost(mux)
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
