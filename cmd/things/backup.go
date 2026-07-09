package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/michaeldwan/things/internal/backup"
	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/storage"
)

type BackupCmd struct {
	Create BackupCreateCmd `cmd:"" default:"withargs" help:"Create a manual backup of the local DB."`
	List   BackupListCmd   `cmd:"" help:"List local DB backups."`
	Prune  BackupPruneCmd  `cmd:"" help:"Apply backup retention now."`
}

type BackupCreateCmd struct{}
type BackupListCmd struct{}
type BackupPruneCmd struct{}

func (c *BackupCreateCmd) Run(ctx context.Context, database *db.DB, store storage.Resolved) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	now := time.Now()
	file, err := backup.Create(conn, store.BackupsDir(), backup.Manual, now)
	if err != nil {
		return err
	}
	if _, err := backup.Prune(store.BackupsDir(), now); err != nil {
		return err
	}

	return json.NewEncoder(os.Stdout).Encode(file)
}

func (c *BackupListCmd) Run(_ context.Context, store storage.Resolved) error {
	backups, err := backup.List(store.BackupsDir())
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for _, b := range backups {
		if err := enc.Encode(b); err != nil {
			return fmt.Errorf("backup list: encode: %w", err)
		}
	}
	return nil
}

func (c *BackupPruneCmd) Run(_ context.Context, store storage.Resolved) error {
	deleted, err := backup.Prune(store.BackupsDir(), time.Now())
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for _, file := range deleted {
		if err := enc.Encode(file); err != nil {
			return fmt.Errorf("backup prune: encode: %w", err)
		}
	}
	return nil
}
