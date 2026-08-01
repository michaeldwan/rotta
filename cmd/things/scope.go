package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/michaeldwan/things/internal/backup"
	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/storage"
	"github.com/michaeldwan/things/internal/thingserr"
	"zombiezen.com/go/sqlite"
)

// ScopeCmd is the parent for project-scope maintenance commands. Bare
// `things scope` has no default verb; Kong prints usage and exits.
type ScopeCmd struct {
	List   ScopeListCmd   `cmd:"" help:"Survey every project scope in the store."`
	Rename ScopeRenameCmd `cmd:"" help:"Rename a scope id across all rows, merging into the target if it exists."`
	Delete ScopeDeleteCmd `cmd:"" help:"Permanently remove a scope after previewing the effect."`
}

// ScopeListCmd runs the survey behind `things scope list`.
type ScopeListCmd struct{}

// ScopeRenameCmd runs the rename behind `things scope rename`.
type ScopeRenameCmd struct {
	Old string `arg:"" required:"" help:"Scope id to replace. Accepts a typed kind:value id or a bare value normalized like --project."`
	New string `arg:"" required:"" help:"Scope id to replace it with. Accepts a typed kind:value id or a bare value normalized like --project."`
}

// ScopeDeleteCmd runs the deletion behind `things scope delete`.
type ScopeDeleteCmd struct {
	ID  string `arg:"" required:"" help:"Scope id to remove. Accepts a typed kind:value id or a bare value normalized like --project."`
	Yes bool   `help:"Execute the deletion. Without this flag, the command previews the effect and takes no action."`
}

func (c *ScopeDeleteCmd) Run(ctx context.Context, database *db.DB, store storage.Resolved) error {
	target, err := normalizeScopeArg(c.ID)
	if err != nil {
		return err
	}

	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	if !c.Yes {
		result, err := db.DeleteScope(conn, target, true)
		if err != nil {
			return err
		}
		return emitDeleteResult(result, nil)
	}

	var result db.DeleteScopeResult
	backupFile, err := runScopeMutationWithBackup(ctx, database, conn, store, "scope delete",
		func(conn *sqlite.Conn) error {
			preview, err := db.DeleteScope(conn, target, true)
			if err != nil {
				return err
			}
			if len(preview.StrandedTasks) > 0 {
				return &db.TaskParentError{Tasks: preview.StrandedTasks}
			}
			return nil
		},
		func(conn *sqlite.Conn) error {
			var err error
			result, err = db.DeleteScope(conn, target, false)
			return err
		},
	)
	if err != nil {
		return err
	}
	return emitDeleteResult(result, &backupFile.Path)
}

func emitDeleteResult(result db.DeleteScopeResult, backupPath *string) error {
	return emitJSON(os.Stdout, struct {
		Scope         string       `json:"scope"`
		DryRun        bool         `json:"dry_run"`
		ThingsDeleted int          `json:"things_deleted"`
		ThingsKept    int          `json:"things_kept"`
		EdgesSevered  int          `json:"edges_severed"`
		StrandedTasks []db.TaskRef `json:"stranded_tasks"`
		Backup        *string      `json:"backup"`
	}{
		Scope:         result.Scope,
		DryRun:        result.DryRun,
		ThingsDeleted: result.ThingsDeleted,
		ThingsKept:    result.ThingsKept,
		EdgesSevered:  result.EdgesSevered,
		StrandedTasks: result.StrandedTasks,
		Backup:        backupPath,
	})
}

func (c *ScopeListCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	resolved := map[string]bool{}
	res, err := project.Resolve(project.Env{})
	if err != nil && !errors.Is(err, project.ErrUnresolved) {
		return err
	}
	if err == nil {
		for _, id := range res.IDs() {
			resolved[id] = true
		}
	}

	entries, err := db.SurveyScopes(conn, resolved)
	if err != nil {
		return err
	}

	enc := newJSONEncoder(os.Stdout)
	for _, e := range entries {
		if err := enc.Encode(e); err != nil {
			return err
		}
	}
	return nil
}

func (c *ScopeRenameCmd) Run(ctx context.Context, database *db.DB, store storage.Resolved) error {
	from, err := normalizeScopeArg(c.Old)
	if err != nil {
		return err
	}
	to, err := normalizeScopeArg(c.New)
	if err != nil {
		return err
	}

	if from == to {
		return &thingserr.ValidationError{
			Field:   "from",
			Message: "cannot rename a scope to itself",
		}
	}

	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	var result db.RenameScopeResult
	backupFile, err := runScopeMutationWithBackup(ctx, database, conn, store, "scope rename",
		func(conn *sqlite.Conn) error {
			exists, err := db.HasScope(conn, from)
			if err != nil {
				return err
			}
			if !exists {
				return &thingserr.ValidationError{
					Field:   "from",
					Message: "scope not found in store: " + from,
				}
			}
			return nil
		},
		func(conn *sqlite.Conn) error {
			var err error
			result, err = db.RenameScope(conn, from, to)
			return err
		},
	)
	if err != nil {
		return err
	}

	return emitJSON(os.Stdout, struct {
		From            string `json:"from"`
		To              string `json:"to"`
		ThingsRewritten int    `json:"things_rewritten"`
		Merged          bool   `json:"merged"`
		Backup          string `json:"backup"`
	}{
		From:            from,
		To:              to,
		ThingsRewritten: result.ThingsRewritten,
		Merged:          result.Merged,
		Backup:          backupFile.Path,
	})
}

func runScopeMutationWithBackup(
	ctx context.Context,
	database *db.DB,
	mutationConn *sqlite.Conn,
	store storage.Resolved,
	operation string,
	validate func(*sqlite.Conn) error,
	mutate func(*sqlite.Conn) error,
) (backup.File, error) {
	backupConn, err := database.Conn(ctx)
	if err != nil {
		return backup.File{}, err
	}
	defer database.Put(backupConn)

	var backupFile backup.File
	now := time.Now()
	err = db.WithTx(mutationConn, func() error {
		// BEGIN IMMEDIATE blocks every SQLite writer, including processes that know
		// nothing about this command. VACUUM INTO reads through a second connection,
		// then the mutation runs before the writer lock is released. The backup is
		// therefore the exact committed state immediately before the mutation.
		if err := validate(mutationConn); err != nil {
			return err
		}
		backupFile, err = backup.Create(backupConn, store.BackupsDir(), backup.Scope, now)
		if err != nil {
			return fmt.Errorf("%s: backup: %w", operation, err)
		}
		if _, err := backup.Prune(store.BackupsDir(), now); err != nil {
			return fmt.Errorf("%s: prune backups: %w", operation, err)
		}
		return mutate(mutationConn)
	})
	if err != nil {
		return backup.File{}, err
	}
	return backupFile, nil
}

// normalizeScopeArg resolves a scope argument the same way --project does: an
// already-typed kind:value id is kept verbatim, and a bare value is normalized
// like a remote and classified. Typed ids preserve internal or trailing
// whitespace in their value; only bare values are trimmed.
func normalizeScopeArg(arg string) (string, error) {
	if strings.TrimSpace(arg) == "" {
		return "", &thingserr.ValidationError{
			Field:   "scope",
			Message: "scope argument must not be empty",
		}
	}
	if s, ok := project.ParseID(arg); ok {
		return s.ID(), nil
	}
	return project.ResolveScopeArg(strings.TrimSpace(arg)), nil
}
