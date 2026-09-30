package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"syscall"
	"time"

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
	Claim   ClaimCmd   `cmd:"" help:"Claim a thing as being worked right now (sets the claimed signal, out of plain ready)."`
	Release ReleaseCmd `cmd:"" help:"Release a claimed thing (clears the claimed signal)."`
	Schema  SchemaCmd  `cmd:"" help:"Print JSON Schema for command inputs and outputs."`
	Web     WebCmd     `cmd:"" help:"Launch the browser dashboard (JSON API with a status write, embedded SPA, and the MCP server)."`
	Serve   ServeCmd   `cmd:"" help:"Run the dashboard and MCP server in the foreground without opening a browser, for a process supervisor. Exits non-zero if its port is held."`
	Prime   PrimeCmd   `cmd:"" help:"Print session-stable context for an agent."`
	Setup   SetupCmd   `cmd:"" help:"Install plugins that wire things into agent tools."`
	Backup  BackupCmd  `cmd:"" help:"Create, list, and prune local DB backups."`
	Scope   ScopeCmd   `cmd:"" help:"Project-scope maintenance commands."`
	Version VersionCmd `cmd:"" help:"Print version information."`
}

type VersionCmd struct{}

type versionMetadata struct {
	moduleVersion string
	revision      string
	commitTime    string
	modified      bool
}

type versionData struct {
	release  bool
	version  string
	revision string
	builtAt  string
	metadata versionMetadata
	goos     string
	goarch   string
}

func (v *VersionCmd) Run() error {
	fmt.Println(formatVersion(versionData{
		release:  devhelpers.IsRelease,
		version:  devhelpers.Version,
		revision: devhelpers.Revision,
		builtAt:  devhelpers.BuiltAt,
		metadata: readVersionMetadata(),
		goos:     runtime.GOOS,
		goarch:   runtime.GOARCH,
	}))
	return nil
}

func readVersionMetadata() versionMetadata {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return versionMetadata{moduleVersion: "dev"}
	}
	metadata := versionMetadata{moduleVersion: info.Main.Version}
	for _, setting := range info.Settings {
		switch setting.Key {
		case "vcs.revision":
			metadata.revision = setting.Value
		case "vcs.time":
			metadata.commitTime = setting.Value
		case "vcs.modified":
			metadata.modified = setting.Value == "true"
		}
	}
	return metadata
}

func formatVersion(data versionData) string {
	platform := data.goos + "/" + data.goarch
	if data.release && data.version != "" && data.revision != "" && data.builtAt != "" {
		builtAt := data.builtAt
		if parsed, err := time.Parse(time.RFC3339, builtAt); err == nil {
			builtAt = parsed.UTC().Format(time.RFC3339)
		}
		return fmt.Sprintf(
			"things %s (%s, built %s, %s)",
			strings.TrimPrefix(data.version, "v"),
			shortRevision(data.revision),
			builtAt,
			platform,
		)
	}
	if data.metadata.revision == "" {
		return fmt.Sprintf("things %s (%s)", data.metadata.moduleVersion, platform)
	}
	dirty := ""
	if data.metadata.modified {
		dirty = "-dirty"
	}
	return fmt.Sprintf(
		"things %s%s (%s, %s)",
		shortRevision(data.metadata.revision),
		dirty,
		data.metadata.commitTime,
		platform,
	)
}

func shortRevision(revision string) string {
	if len(revision) > 12 {
		return revision[:12]
	}
	return revision
}

type storeResolver func() (storage.Resolved, error)

func triggersBackup(command string) bool {
	fields := strings.Fields(command)
	if len(fields) == 0 {
		return false
	}
	switch fields[0] {
	case "new", "comment", "show", "list", "update", "delete", "link", "unlink", "apply", "tree", "ready":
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

	resolveStore := storeResolver(func() (storage.Resolved, error) {
		return storage.Resolve(storage.Options{DBPath: cli.DB, Release: devhelpers.IsRelease})
	})

	kctx := kong.Parse(&cli,
		kong.Name("things"),
		kong.Description("A structured, queryable task system."),
		kong.BindTo(ctx, (*context.Context)(nil)),
		kong.Bind(resolveStore),
		kong.BindSingletonProvider(func(resolve storeResolver) (storage.Resolved, error) {
			return resolve()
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
	if encErr := emitJSON(os.Stderr, resp); encErr != nil {
		fmt.Fprintf(os.Stderr, "error: %s\n", err)
	}
	os.Exit(1)
}
