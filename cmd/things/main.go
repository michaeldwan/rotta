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
	"syscall"

	"github.com/alecthomas/kong"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/sync/config"
	"github.com/michaeldwan/things/internal/sync/state"
	"github.com/michaeldwan/things/internal/thingserr"
)

type CLI struct {
	DB string `help:"Path to database file." default:"${db_path}" env:"THINGS_DB"`

	New     NewCmd     `cmd:"" help:"Create a new work thing."`
	Comment CommentCmd `cmd:"" help:"Capture a comment, optionally attached to things."`
	Show    ShowCmd    `cmd:"" help:"Show a thing by ID or prefix."`
	List    ListCmd    `cmd:"" help:"List things."`
	Update  UpdateCmd  `cmd:"" help:"Update a thing."`
	Delete  DeleteCmd  `cmd:"" help:"Delete a thing and the rows it owns (sync-safe tombstone)."`
	Link    LinkCmd    `cmd:"" help:"Create a typed edge between two things."`
	Unlink  UnlinkCmd  `cmd:"" help:"Remove a typed edge between two things."`
	Apply   ApplyCmd   `cmd:"" help:"Run a batch of op-tagged operations in one transaction, with $ref handles."`
	Tree    TreeCmd    `cmd:"" help:"Show the child_of hierarchy rooted at a thing."`
	Ready   ReadyCmd   `cmd:"" help:"List things eligible to be picked up right now."`
	Facets  FacetsCmd  `cmd:"" help:"Show declared facets, or the value distribution for one."`
	Schema  SchemaCmd  `cmd:"" help:"Print JSON Schema for command inputs and outputs."`
	Tui     TuiCmd     `cmd:"" help:"Launch the read-only terminal UI."`
	Web     WebCmd     `cmd:"" help:"Launch the browser dashboard (read-only JSON API + embedded SPA)."`
	Prime   PrimeCmd   `cmd:"" help:"Print session-stable context for an agent."`
	Setup   SetupCmd   `cmd:"" help:"Install plugins that wire things into agent tools."`
	Sync    SyncCmd    `cmd:"" help:"Sync the local DB against a configured remote."`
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

func defaultDBPath() string {
	dir := os.Getenv("XDG_CONFIG_HOME")
	if dir == "" {
		dir = filepath.Join(os.Getenv("HOME"), ".config")
	}
	return filepath.Join(dir, "things", "things.db")
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	cli := CLI{}

	// Convert a legacy config.toml to config.json once, up front, so every
	// command (notably `sync setup`'s existence check) only ever sees
	// config.json. Best effort: a real failure is surfaced again by the sync
	// commands' own config.Load, so a broken config never blocks unrelated
	// commands like `things list`.
	if dir, err := state.ConfigDir(); err == nil {
		if err := config.MigrateLegacyIfNeeded(dir); err != nil {
			fmt.Fprintf(os.Stderr, "warning: sync config migration: %s\n", err)
		}
	}

	var cleanups []func()
	defer func() {
		for i := len(cleanups) - 1; i >= 0; i-- {
			cleanups[i]()
		}
	}()

	kctx := kong.Parse(&cli,
		kong.Name("things"),
		kong.Description("A structured, queryable, syncable task system."),
		kong.Vars{"db_path": defaultDBPath()},
		kong.BindTo(ctx, (*context.Context)(nil)),
		kong.BindSingletonProvider(func() (*db.DB, error) {
			d, err := db.Open(cli.DB)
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
