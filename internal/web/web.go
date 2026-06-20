// Package web is the read-only JSON API and embedded SPA shell for things
// (`things web`). It is a peer to internal/tui, consuming internal/db: Go
// renders no HTML, only JSON; the SolidJS frontend is built by Vite and served
// from the embedded dist tree.
package web

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	"golang.org/x/term"

	"github.com/michaeldwan/things/internal/db"
)

// uiFS embeds the built frontend. The dist tree is generated, not committed:
// the `web-build` mise task runs the Vite build that populates it, and it's a
// prerequisite of `mise run lint`/`build`/`binstall`/`test`. Only a committed
// dist/.gitkeep is tracked; the `all:` prefix embeds it so a bare `go run`
// (e.g. the bin/things wrapper on a fresh worktree) compiles before any build
// has populated dist. Build via mise to serve the real SPA.
//
//go:embed all:ui/dist
var uiFS embed.FS

// Server serves the JSON read API and the embedded SPA over loopback.
type Server struct {
	database *db.DB

	// mu guards baseCtx and boundAddr, both published by Run. baseCtx is the
	// server-lifetime context that backs the pinned data_version connection: that
	// connection's interrupt binds to the context of the call that first acquired
	// it, so the watermark read must use a context that outlives any one request.
	// boundAddr is the listener address, unknown until Run picks a random port.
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

// Run binds 127.0.0.1 on a random port, prints and opens the URL, and serves
// until ctx is canceled (Ctrl-C), then shuts down cleanly. It mirrors
// `things tui`: foreground, loopback-only, Ctrl-C to stop.
func (s *Server) Run(ctx context.Context) error {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("web: listen: %w", err)
	}

	s.mu.Lock()
	s.baseCtx = ctx
	s.boundAddr = ln.Addr().String()
	s.mu.Unlock()

	url := "http://" + ln.Addr().String()
	// ReadHeaderTimeout bounds the header read so a stalled client can't hold a
	// connection open indefinitely. The exposure is minimal on a loopback-only
	// server, but the bound is free and keeps the gosec slow-loris check quiet.
	srv := &http.Server{Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second}

	serveErr := make(chan error, 1)
	go func() {
		serveErr <- srv.Serve(ln)
	}()

	fmt.Fprintf(os.Stderr, "things web listening on %s\n", url)
	// Skip the browser launch when stdout is not a terminal (CI, tests, pipes):
	// there's no human session to hand the URL to, and spawning `open` there is
	// noise. The URL is printed regardless, so a real session can open it.
	if term.IsTerminal(int(os.Stdout.Fd())) {
		openBrowser(url)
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
	mux.HandleFunc("GET /api/things/{id}", s.handleThing)
	mux.HandleFunc("POST /api/things/{id}/status", s.handleStatusWrite)
	mux.HandleFunc("GET /api/meta", s.handleMeta)
	mux.HandleFunc("GET /api/version", s.handleVersion)
	// Anything not under /api/ serves the embedded SPA. http.FileServerFS 404s
	// unknown paths; SPA-route fallback (rewriting deep links to index.html) is
	// the frontend leaf's concern, not this skeleton's.
	mux.Handle("/", s.spaHandler())
	return mux
}

func (s *Server) spaHandler() http.Handler {
	dist, err := fs.Sub(uiFS, "ui/dist")
	if err != nil {
		// fs.Sub only fails on a malformed path, which is the compile-time
		// constant "ui/dist" here, so a failure means the embed itself is broken.
		panic("web: ui/dist embed: " + err.Error())
	}
	return http.FileServerFS(dist)
}
