package backup

import (
	"cmp"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

type Reason string

const (
	Premigrate Reason = "premigrate"
	Periodic   Reason = "periodic"
	Manual     Reason = "manual"
	Scope      Reason = "scope"
)

const Interval = 2 * time.Hour

const (
	namePrefix = "things-"
	nameSuffix = ".db"
	timeLayout = "20060102T150405Z"
)

func Name(t time.Time, r Reason) string {
	return fmt.Sprintf("%s%s-%s%s", namePrefix, t.UTC().Format(timeLayout), r, nameSuffix)
}

func ParseName(name string) (time.Time, Reason, bool) {
	return parseName(name)
}

func parseName(name string) (time.Time, Reason, bool) {
	trimmed, ok := strings.CutPrefix(name, namePrefix)
	if !ok {
		return time.Time{}, "", false
	}
	trimmed, ok = strings.CutSuffix(trimmed, nameSuffix)
	if !ok {
		return time.Time{}, "", false
	}

	stamp, reasonText, ok := strings.Cut(trimmed, "-")
	if !ok {
		return time.Time{}, "", false
	}
	t, err := time.Parse(timeLayout, stamp)
	if err != nil {
		return time.Time{}, "", false
	}

	reason := Reason(reasonText)
	switch reason {
	case Premigrate, Periodic, Manual, Scope:
		return t, reason, true
	default:
		return time.Time{}, "", false
	}
}

func RunPeriodic(conn *sqlite.Conn, backupsDir string, now time.Time, skipCreate bool) (created File, ok bool, err error) {
	if !skipCreate {
		due, err := Due(backupsDir, now, Interval)
		if err != nil {
			return File{}, false, err
		}
		if due {
			created, err = Create(conn, backupsDir, Periodic, now)
			if err != nil {
				return File{}, false, err
			}
			ok = true
		}
	}
	if _, err := Prune(backupsDir, now); err != nil {
		return created, ok, err
	}
	return created, ok, nil
}

func Create(conn *sqlite.Conn, backupsDir string, r Reason, now time.Time) (File, error) {
	if err := os.MkdirAll(backupsDir, 0o700); err != nil {
		return File{}, fmt.Errorf("backup: create directory %s: %w", backupsDir, err)
	}

	for offset := range 60 {
		createdAt := now.Add(time.Duration(offset) * time.Second).UTC().Truncate(time.Second)
		path := filepath.Join(backupsDir, Name(createdAt, r))
		if _, err := os.Stat(path); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return File{}, fmt.Errorf("backup: stat %s: %w", path, err)
		}

		if err := sqlitex.ExecuteTransient(conn, "VACUUM INTO ?;", &sqlitex.ExecOptions{
			Args: []any{path},
		}); err != nil {
			if strings.Contains(err.Error(), "output file already exists") {
				continue
			}
			return File{}, fmt.Errorf("backup: create %s: %w", path, err)
		}
		if err := os.Chmod(path, 0o600); err != nil {
			return File{}, fmt.Errorf("backup: chmod %s: %w", path, err)
		}
		info, err := os.Stat(path)
		if err != nil {
			return File{}, fmt.Errorf("backup: stat %s: %w", path, err)
		}
		return File{Path: path, Reason: r, CreatedAt: createdAt, Size: info.Size()}, nil
	}
	return File{}, fmt.Errorf("backup: create: no available timestamped path in %s", backupsDir)
}

func Due(backupsDir string, now time.Time, interval time.Duration) (bool, error) {
	entries, err := os.ReadDir(backupsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return true, nil
		}
		return false, fmt.Errorf("backup: read directory %s: %w", backupsDir, err)
	}

	var newest time.Time
	for _, entry := range entries {
		t, reason, ok := parseName(entry.Name())
		if !ok || reason != Periodic {
			continue
		}
		if newest.IsZero() || t.After(newest) {
			newest = t
		}
	}
	if newest.IsZero() {
		return true, nil
	}
	return now.Sub(newest) > interval, nil
}

func Prune(backupsDir string, now time.Time) ([]File, error) {
	backups, err := listBackupsOldestFirst(backupsDir)
	if err != nil {
		return nil, err
	}

	keep := map[string]bool{}
	newestByDay := map[string]File{}
	for _, backup := range backups {
		age := now.Sub(backup.CreatedAt)
		if age < 24*time.Hour {
			keep[backup.Path] = true
			continue
		}

		day := backup.CreatedAt.UTC().Format("2006-01-02")
		newest, ok := newestByDay[day]
		if !ok || backup.CreatedAt.After(newest.CreatedAt) {
			newestByDay[day] = backup
		}
	}
	for _, backup := range newestByDay {
		keep[backup.Path] = true
	}
	for _, backup := range backups {
		if keep[backup.Path] && now.Sub(backup.CreatedAt) >= 72*time.Hour {
			keep[backup.Path] = false
		}
	}

	deleted := []File{}
	for _, backup := range backups {
		if keep[backup.Path] {
			continue
		}
		if err := os.Remove(backup.Path); err != nil {
			return deleted, fmt.Errorf("backup: remove %s: %w", backup.Path, err)
		}
		deleted = append(deleted, backup)
	}
	return deleted, nil
}

type File struct {
	Path      string    `json:"path"`
	Reason    Reason    `json:"reason"`
	CreatedAt time.Time `json:"created_at"`
	Size      int64     `json:"size"`
}

func List(backupsDir string) ([]File, error) {
	entries, err := os.ReadDir(backupsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []File{}, nil
		}
		return nil, fmt.Errorf("backup: read directory %s: %w", backupsDir, err)
	}

	backups := make([]File, 0, len(entries))
	for _, entry := range entries {
		t, reason, ok := parseName(entry.Name())
		if !ok {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return nil, fmt.Errorf("backup: stat %s: %w", filepath.Join(backupsDir, entry.Name()), err)
		}
		backups = append(backups, File{
			Path:      filepath.Join(backupsDir, entry.Name()),
			Reason:    reason,
			CreatedAt: t,
			Size:      info.Size(),
		})
	}
	sort.Slice(backups, func(i, j int) bool {
		return backups[i].CreatedAt.After(backups[j].CreatedAt)
	})
	return backups, nil
}

func listBackupsOldestFirst(backupsDir string) ([]File, error) {
	backups, err := List(backupsDir)
	if err != nil {
		return nil, err
	}
	sort.Slice(backups, func(i, j int) bool {
		return cmp.Or(
			backups[i].CreatedAt.Compare(backups[j].CreatedAt),
			cmp.Compare(backups[i].Path, backups[j].Path),
		) < 0
	})
	return backups, nil
}
