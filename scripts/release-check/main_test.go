package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var fixtureMetadata = metadata{
	Version: "2026.07.03",
	Commit:  "1234567890abcdef1234567890abcdef12345678",
	Date:    time.Date(2026, time.July, 3, 12, 34, 56, 0, time.UTC),
}

func TestCheckRelease(t *testing.T) {
	t.Run("accepts the release artifact contract", func(t *testing.T) {
		dir := newReleaseFixture(t, fixtureMetadata)

		assert.NoError(t, checkRelease(dir))
	})

	t.Run("rejects an unexpected public archive", func(t *testing.T) {
		dir := newReleaseFixture(t, fixtureMetadata)
		writeArchive(t, filepath.Join(dir, "things_extra.tar.gz"), "things", 0o755, "extra")

		assert.ErrorContains(t, checkRelease(dir), "release archives")
	})

	artifactRoutes := []struct {
		name         string
		artifactName string
		internalType int
	}{
		{name: "uploadable raw binary", artifactName: "things", internalType: 2},
		{name: "signature", artifactName: "things.sig", internalType: 13},
		{name: "certificate", artifactName: "things.pem", internalType: 14},
		{name: "SBOM", artifactName: "things.sbom.json", internalType: 28},
	}
	for _, route := range artifactRoutes {
		t.Run("rejects publishable "+route.name+" artifact", func(t *testing.T) {
			dir := newReleaseFixture(t, fixtureMetadata)
			artifacts := readFixtureArtifacts(t, dir)
			artifacts = append(artifacts, artifact{
				Name:         route.artifactName,
				InternalType: route.internalType,
			})
			writeArtifacts(t, dir, artifacts)

			assert.ErrorContains(t, checkRelease(dir), "public release artifacts")
		})
	}

	configRoutes := []struct {
		name    string
		config  string
		wantErr string
	}{
		{name: "disabled release", config: "release:\n  disable: 'true'\n", wantErr: "release.disable"},
		{name: "templated disable", config: "release:\n  disable: '{{ .Env.NOPE }}'\n", wantErr: "release.disable"},
		{name: "skipped uploads", config: "release:\n  skip_upload: 'true'\n", wantErr: "release.skip_upload"},
		{name: "release ids", config: "release:\n  ids:\n    - things\n", wantErr: "release.ids"},
		{name: "release extra files", config: "release:\n  extra_files:\n    - glob: release-notes.txt\n", wantErr: "release.extra_files"},
	}
	for _, route := range configRoutes {
		t.Run("rejects "+route.name, func(t *testing.T) {
			dir := newReleaseFixture(t, fixtureMetadata)
			require.NoError(t, os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(route.config), 0o600))

			assert.ErrorContains(t, checkRelease(dir), route.wantErr)
		})
	}

	// GoReleaser serializes an explicitly-set `false` as the string "false", so
	// spelling out "definitely publish" must not read as "disabled".
	t.Run("accepts explicitly false publication settings", func(t *testing.T) {
		dir := newReleaseFixture(t, fixtureMetadata)
		config := "release:\n  disable: 'false'\n  skip_upload: 'false'\n"
		require.NoError(t, os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(config), 0o600))

		assert.NoError(t, checkRelease(dir))
	})

	t.Run("rejects included metadata", func(t *testing.T) {
		dir := newReleaseFixture(t, fixtureMetadata)
		config := "release:\n  include_meta: true\n"
		require.NoError(t, os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(config), 0o600))

		assert.ErrorContains(t, checkRelease(dir), "release.include_meta")
	})

	metadataRoutes := []struct {
		name    string
		content string
		wantErr string
	}{
		{name: "unparseable metadata", content: "{", wantErr: "parse release metadata"},
		{
			name:    "metadata missing the commit",
			content: `{"version":"2026.07.03","commit":"","date":"2026-07-03T12:34:56Z"}`,
			wantErr: "missing version, commit, or date",
		},
	}
	for _, route := range metadataRoutes {
		t.Run("rejects "+route.name, func(t *testing.T) {
			dir := newReleaseFixture(t, fixtureMetadata)
			path := filepath.Join(dir, "metadata.json")
			require.NoError(t, os.WriteFile(path, []byte(route.content), 0o600))

			assert.ErrorContains(t, checkRelease(dir), route.wantErr)
		})
	}

	checksumRoutes := []struct {
		name    string
		rewrite func(lines []string) []string
		wantErr string
	}{
		{
			name:    "a malformed line",
			rewrite: func(lines []string) []string { return append(lines, "not-a-checksum-line") },
			wantErr: "invalid checksum line",
		},
		{
			name:    "a duplicated archive",
			rewrite: func(lines []string) []string { return append(lines, lines[0]) },
			wantErr: "duplicate checksum",
		},
		{
			name:    "a dropped archive",
			rewrite: func(lines []string) []string { return lines[1:] },
			wantErr: "checksum entries = 3, want 4",
		},
		{
			name: "an unknown archive name",
			rewrite: func(lines []string) []string {
				fields := strings.Fields(lines[0])
				return append([]string{fields[0] + "  things_stray.tar.gz"}, lines[1:]...)
			},
			wantErr: "checksum missing",
		},
		{
			name: "a checksum that isn't SHA-256",
			rewrite: func(lines []string) []string {
				fields := strings.Fields(lines[0])
				return append([]string{"abc123  " + fields[1]}, lines[1:]...)
			},
			wantErr: "invalid SHA-256 checksum",
		},
	}
	for _, route := range checksumRoutes {
		t.Run("rejects "+route.name, func(t *testing.T) {
			dir := newReleaseFixture(t, fixtureMetadata)
			path := filepath.Join(dir, fmt.Sprintf("things_%s_checksums.txt", fixtureMetadata.Version))
			data, err := os.ReadFile(path)
			require.NoError(t, err)
			lines := route.rewrite(strings.Split(strings.TrimSpace(string(data)), "\n"))
			content := strings.Join(lines, "\n") + "\n"
			require.NoError(t, os.WriteFile(path, []byte(content), 0o600))

			assert.ErrorContains(t, checkRelease(dir), route.wantErr)
		})
	}

	t.Run("rejects a checksum mismatch", func(t *testing.T) {
		dir := newReleaseFixture(t, fixtureMetadata)
		name := fmt.Sprintf("things_%s_checksums.txt", fixtureMetadata.Version)
		path := filepath.Join(dir, name)
		data, err := os.ReadFile(path)
		require.NoError(t, err)
		if data[0] == '0' {
			data[0] = '1'
		} else {
			data[0] = '0'
		}
		require.NoError(t, os.WriteFile(path, data, 0o600))

		assert.ErrorContains(t, checkRelease(dir), "checksum mismatch")
	})

	t.Run("rejects a corrupt gzip footer after checksum refresh", func(t *testing.T) {
		dir := newReleaseFixture(t, fixtureMetadata)
		archive := filepath.Join(dir, expectedArchives(fixtureMetadata.Version)[0])
		data, err := os.ReadFile(archive)
		require.NoError(t, err)
		data[len(data)-8] ^= 0xff
		require.NoError(t, os.WriteFile(archive, data, 0o600))
		writeChecksums(t, dir, fixtureMetadata.Version)

		assert.ErrorContains(t, checkRelease(dir), "compressed data")
	})

	t.Run("runs the packaged native binary", func(t *testing.T) {
		metadata := fixtureMetadata
		metadata.Commit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
		dir := newReleaseFixture(t, metadata)
		native := nativeArchive(metadata.Version)
		writeArchive(t, filepath.Join(dir, native), "things", 0o755, "#!/bin/sh\necho wrong\n")
		writeChecksums(t, dir, metadata.Version)

		assert.ErrorContains(t, checkRelease(dir), "packaged things version")
	})

	// checkArchive rejects a multi-entry archive first, so extractBinary's own
	// copy of that check is only reachable through checkNativeProvenance.
	t.Run("rejects a native archive holding more than the binary", func(t *testing.T) {
		dir := newReleaseFixture(t, fixtureMetadata)
		native := filepath.Join(dir, nativeArchive(fixtureMetadata.Version))
		writeArchiveEntries(t, native, "things", 0o755, tar.TypeReg, true, "#!/bin/sh\n")

		assert.ErrorContains(t, checkNativeProvenance(dir, fixtureMetadata), "only the things executable")
	})

	t.Run("times out the packaged native binary", func(t *testing.T) {
		dir := newReleaseFixture(t, fixtureMetadata)
		native := nativeArchive(fixtureMetadata.Version)
		writeArchive(t, filepath.Join(dir, native), "things", 0o755, "#!/bin/sh\nwhile :; do :; done\n")

		started := time.Now()
		err := checkNativeProvenanceWithin(dir, fixtureMetadata, 20*time.Millisecond)

		assert.ErrorContains(t, err, "timed out after 20ms")
		assert.Less(t, time.Since(started), time.Second)
	})
}

func TestCheckArchive(t *testing.T) {
	tests := []struct {
		name       string
		entry      string
		mode       int64
		typeflag   byte
		extraEntry bool
		wantErr    string
	}{
		{name: "root executable", entry: "things", mode: 0o755},
		{name: "nested executable", entry: "bin/things", mode: 0o755, wantErr: "root-level things"},
		{name: "not executable", entry: "things", mode: 0o644, wantErr: "executable"},
		// An executable-looking symlink or directory passes the mode check, so
		// only the IsRegular half rejects it.
		{name: "symlink named things", entry: "things", mode: 0o777, typeflag: tar.TypeSymlink, wantErr: "executable"},
		{name: "directory named things", entry: "things", mode: 0o755, typeflag: tar.TypeDir, wantErr: "executable"},
		{name: "additional file", entry: "things", mode: 0o755, extraEntry: true, wantErr: "only the things executable"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "archive.tar.gz")
			typeflag := tt.typeflag
			if typeflag == 0 {
				typeflag = tar.TypeReg
			}
			writeArchiveEntries(t, path, tt.entry, tt.mode, typeflag, tt.extraEntry, "binary")

			err := checkArchive(path)

			if tt.wantErr == "" {
				assert.NoError(t, err)
				return
			}
			assert.ErrorContains(t, err, tt.wantErr)
		})
	}
}

func newReleaseFixture(t *testing.T, metadata metadata) string {
	t.Helper()
	dir := t.TempDir()
	data := fmt.Sprintf(
		`{"version":%q,"commit":%q,"date":%q}`,
		metadata.Version,
		metadata.Commit,
		metadata.Date.Format(time.RFC3339),
	)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "metadata.json"), []byte(data), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "config.yaml"), []byte("release: {}\n"), 0o600))

	wantVersion := fmt.Sprintf(
		"things %s (%s, built %s, %s/%s)",
		metadata.Version,
		metadata.Commit[:12],
		metadata.Date.UTC().Format(time.RFC3339),
		runtime.GOOS,
		runtime.GOARCH,
	)
	for _, archive := range expectedArchives(metadata.Version) {
		contents := "binary"
		if archive == nativeArchive(metadata.Version) {
			contents = fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' %q\n", wantVersion)
		}
		writeArchive(t, filepath.Join(dir, archive), "things", 0o755, contents)
	}
	writeChecksums(t, dir, metadata.Version)
	artifacts := []artifact{
		{Name: "metadata.json", InternalType: goreleaserMetadataArtifact},
		{Name: "things", InternalType: goreleaserBinaryArtifact},
	}
	for _, archive := range expectedArchives(metadata.Version) {
		artifacts = append(artifacts, artifact{Name: archive, InternalType: goreleaserArchiveArtifact})
	}
	artifacts = append(artifacts, artifact{
		Name:         fmt.Sprintf("things_%s_checksums.txt", metadata.Version),
		InternalType: goreleaserChecksumArtifact,
	})
	writeArtifacts(t, dir, artifacts)
	return dir
}

func nativeArchive(version string) string {
	osName := runtime.GOOS
	if osName == "darwin" {
		osName = "macos"
	}
	return fmt.Sprintf("things_%s_%s_%s.tar.gz", version, osName, runtime.GOARCH)
}

func writeArchive(t *testing.T, path, name string, mode int64, contents string) {
	t.Helper()
	writeArchiveEntries(t, path, name, mode, tar.TypeReg, false, contents)
}

func writeArchiveEntries(t *testing.T, path, name string, mode int64, typeflag byte, extraEntry bool, contents string) {
	t.Helper()
	file, err := os.Create(path)
	require.NoError(t, err)
	compressed := gzip.NewWriter(file)
	archive := tar.NewWriter(compressed)
	writeTarEntry(t, archive, name, mode, typeflag, contents)
	if extraEntry {
		writeTarEntry(t, archive, "README", 0o644, tar.TypeReg, "extra")
	}
	require.NoError(t, archive.Close())
	require.NoError(t, compressed.Close())
	require.NoError(t, file.Close())
}

func writeTarEntry(t *testing.T, archive *tar.Writer, name string, mode int64, typeflag byte, contents string) {
	t.Helper()
	header := &tar.Header{Name: name, Mode: mode, Typeflag: typeflag}
	// Only regular files carry a payload; a symlink or directory header with a
	// non-zero size is rejected by tar.Writer.
	switch typeflag {
	case tar.TypeReg:
		header.Size = int64(len(contents))
	case tar.TypeSymlink:
		header.Linkname = contents
	}
	require.NoError(t, archive.WriteHeader(header))
	if typeflag != tar.TypeReg {
		return
	}
	_, err := archive.Write([]byte(contents))
	require.NoError(t, err)
}

func readFixtureArtifacts(t *testing.T, dir string) []artifact {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "artifacts.json"))
	require.NoError(t, err)
	var artifacts []artifact
	require.NoError(t, json.Unmarshal(data, &artifacts))
	return artifacts
}

func writeArtifacts(t *testing.T, dir string, artifacts []artifact) {
	t.Helper()
	data, err := json.Marshal(artifacts)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "artifacts.json"), data, 0o600))
}

func writeChecksums(t *testing.T, dir, version string) {
	t.Helper()
	var checksums strings.Builder
	for _, archive := range expectedArchives(version) {
		data, err := os.ReadFile(filepath.Join(dir, archive))
		require.NoError(t, err)
		fmt.Fprintf(&checksums, "%x  %s\n", sha256.Sum256(data), archive)
	}
	name := fmt.Sprintf("things_%s_checksums.txt", version)
	require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte(checksums.String()), 0o600))
}
