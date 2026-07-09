package main

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/michaeldwan/things/internal/backup"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBackupFileJSONShape(t *testing.T) {
	file := backup.File{
		Path:      "/tmp/backups/things-20260708T120000Z-manual.db",
		Reason:    backup.Manual,
		CreatedAt: time.Date(2026, 7, 8, 12, 0, 0, 0, time.UTC),
		Size:      123,
	}

	got, err := json.Marshal(file)
	require.NoError(t, err)
	assert.JSONEq(t, `{"path":"/tmp/backups/things-20260708T120000Z-manual.db","reason":"manual","created_at":"2026-07-08T12:00:00Z","size":123}`, string(got))
}
