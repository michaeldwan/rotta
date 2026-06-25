// Package syncfs holds small filesystem helpers shared by the sync packages.
package syncfs

import (
	"fmt"
	"os"
	"path/filepath"
)

// WriteAtomic writes data to path atomically: it creates the parent directory,
// writes to a temp file in that same directory, and renames it over path. A
// crash mid-write leaves any previous file intact. The temp file is removed on
// every failure path — including a failed rename — so a botched write never
// leaves a stray *.tmp-* file behind.
func WriteAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("temp file: %w", err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("write %s: %w", tmpPath, err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("close %s: %w", tmpPath, err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("rename %s: %w", tmpPath, err)
	}
	return nil
}
