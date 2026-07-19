package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strings"
	"syscall"

	"github.com/alecthomas/kong"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/devhelpers"
	"github.com/michaeldwan/things/internal/storage"
	"github.com/michaeldwan/things/internal/thingserr"
)

type CLI struct {
	DB string `help:"Path to database file."`

	New     NewCmd     `cmd:"" help:"Create a new work thing."`
	Comment CommentCmd `cmd:"" help:"Capture a comment, optionally attached to things."`
	Show    ShowCmd    `cmd:"" help:"Show a thing by ID or prefix."`
	List    ListCmd    `cmd:"" help:"List things."`
	Update  UpdateCmd  `cmd:"" help:"Update a thing."`
	Delete  DeleteCmd  `cmd:"" help:"Delete a thing and locally tombstone the rows it owns."`
	Link    LinkCmd    `cmd:"" help:"Create a typed edge between two things."`
	Unlink  UnlinkCmd  `cmd:"" help:"Remove a typed edge between two things."`
	Apply   ApplyCmd   `cmd:"" help:"Run a batch of op-tagged operations in one transaction, with $ref handles."`
	Tree    TreeCmd    `cmd:"" help:"Show the child_of hierarchy rooted at a thing."`
	Ready   ReadyCmd   `cmd:"" help:"List things eligible to be picked up right now."`
	Claim   ClaimCmd   `cmd:"" help:"Claim a thing as being worked right now (sets the claimed signal, out of ready)."`
	Release ReleaseCmd `cmd:"" help:"Release a claimed thing (clears the claimed signal)."`
	Facets  FacetsCmd  `cmd:"" help:"Show declared facets, or the value distribution for one."`
	Schema  SchemaCmd  `cmd:"" help:"Print JSON Schema for command inputs and outputs."`
	Tui     TuiCmd     `cmd:"" help:"Launch the read-only terminal UI."`
	Web     WebCmd     `cmd:"" help:"Launch the browser dashboard (read-only JSON API + embedded SPA)."`
	Prime   PrimeCmd   `cmd:"" help:"Print session-stable context for an agent."`
	Setup   SetupCmd   `cmd:"" help:"Install plugins that wire things into agent tools."`
	Backup  BackupCmd  `cmd:"" help:"Create, list, and prune local DB backups."`
	Version VersionCmd `cmd:"" help:"Print version information."`
}

type VersionCmd struct{}

func (v *VersionCmd) Run() error {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		fmt.Println("things dev")
		return nil
	}
	var rev, when, modified string
	for _, s := range info.Settings {
		switch s.Key {
		case "vcs.revision":
			rev = s.Value
		case "vcs.time":
			when = s.Value
		case "vcs.modified":
			modified = s.Value
		}
	}
	if rev == "" {
		fmt.Printf("things %s\n", info.Main.Version)
		return nil
	}
	if len(rev) > 12 {
		rev = rev[:12]
	}
	dirty := ""
	if modified == "true" {
		dirty = "-dirty"
	}
	fmt.Printf("things %s%s (%s)\n", rev, dirty, when)
	return nil
}

// cleanupLegacySyncArtifacts is a temporary best-effort cleanup for stores
// created before sync was removed. It deletes the sync-only artifact patterns
// from the resolved store directory and swallows every error (including missing
// files): cleanup must never fail the CLI invocation riding on it. config.json
// is deliberately left alone — it is a live config file again, not a sync
// artifact. Delete this shim when the baseline rebuild plan lands.
func cleanupLegacySyncArtifacts(store storage.Resolved) {
	dir := string(store.Dir)
	for _, name := range []string{"sync-state.json", "sync.lock"} {
		_ = os.Remove(filepath.Join(dir, name))
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, "sync-") && strings.HasSuffix(name, ".git") {
			_ = os.RemoveAll(filepath.Join(dir, name))
		}
	}
}

func triggersBackup(command string) bool {
	fields := strings.Fields(command)
	if len(fields) == 0 {
		return false
	}
	switch fields[0] {
	case "new", "comment", "show", "list", "update", "delete", "link", "unlink", "apply", "tree", "ready", "facets":
		return true
	default:
		return false
	}
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	cli := CLI{}
	selected := ""

	var cleanups []func()
	defer func() {
		for _, cleanup := range slices.Backward(cleanups) {
			cleanup()
		}
	}()

	kctx := kong.Parse(&cli,
		kong.Name("things"),
		kong.Description("A structured, queryable task system."),
		kong.BindTo(ctx, (*context.Context)(nil)),
		kong.BindSingletonProvider(func() (storage.Resolved, error) {
			store, err := storage.Resolve(storage.Options{DBPath: cli.DB, Release: devhelpers.IsRelease})
			if err != nil {
				return storage.Resolved{}, err
			}
			cleanupLegacySyncArtifacts(store)
			return store, nil
		}),
		kong.BindSingletonProvider(func(store storage.Resolved) (*db.DB, error) {
			d, err := db.OpenStorage(store, db.WithPeriodicBackup(triggersBackup(selected)))
			if err != nil {
				return nil, err
			}
			cleanups = append(cleanups, func() {
				if err := d.Close(); err != nil {
					fmt.Fprintf(os.Stderr, "warning: db close: %s\n", err)
				}
			})
			return d, nil
		}),
	)
	selected = kctx.Command()

	err := kctx.Run()
	if err != nil {
		exitWithError(err)
	}
}

// errorResponse is the JSON shape written to stderr on failure.
// "error" is always the human-readable message (including wrapping context
// like "source: thing not found: abc"). "code" and "detail" come from the
// Structured interface and are stable for machine consumption.
type errorResponse struct {
	Error  string         `json:"error"`
	Code   string         `json:"code"`
	Detail map[string]any `json:"detail,omitempty"`
}

func exitWithError(err error) {
	if errors.Is(err, errSilentExit) {
		os.Exit(1)
	}
	se := thingserr.AsStructured(err)
	resp := errorResponse{
		Error:  err.Error(),
		Code:   se.ErrorCode(),
		Detail: se.ErrorDetail(),
	}
	if encErr := json.NewEncoder(os.Stderr).Encode(resp); encErr != nil {
		fmt.Fprintf(os.Stderr, "error: %s\n", err)
	}
	os.Exit(1)
}
