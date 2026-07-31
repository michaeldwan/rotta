package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

const (
	distDir              = "release-dist"
	nativeVersionTimeout = 2 * time.Second
	maxVersionOutput     = 32 << 10

	// Values of GoReleaser's artifact.Type enum, as serialized into
	// release-dist/artifacts.json. They come from internal/artifact/artifact.go
	// in goreleaser v2.17.1 — an internal package, so the numbers are not a
	// stable contract. Reverify all four against that file whenever mise.toml's
	// pinned goreleaser version changes; a renumbering here silently accepts a
	// publishable artifact or rejects a good release.
	goreleaserArchiveArtifact  = 1
	goreleaserBinaryArtifact   = 4
	goreleaserChecksumArtifact = 12
	goreleaserMetadataArtifact = 35
)

type metadata struct {
	Version string    `json:"version"`
	Commit  string    `json:"commit"`
	Date    time.Time `json:"date"`
}

type artifact struct {
	Name         string `json:"name"`
	InternalType int    `json:"internal_type"`
}

// releaseConfig covers the release-dist/config.yaml settings that would change
// what the public gets. Deliberately absent: release.draft. The release
// workflow publishes with --draft so this check can inspect the uploaded
// artifacts before anyone can reach them, and goreleaser writes that flag into
// the effective config — so rejecting draft here would reject every release.
type releaseConfig struct {
	Release struct {
		Disable     string      `yaml:"disable"`
		SkipUpload  string      `yaml:"skip_upload"`
		IDs         []string    `yaml:"ids"`
		ExtraFiles  []yaml.Node `yaml:"extra_files"`
		IncludeMeta bool        `yaml:"include_meta"`
	} `yaml:"release"`
}

func main() {
	if err := checkRelease(distDir); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func checkRelease(dir string) error {
	meta, err := readMetadata(filepath.Join(dir, "metadata.json"))
	if err != nil {
		return err
	}

	archives := expectedArchives(meta.Version)
	if err := checkPublicArtifacts(dir, meta.Version, archives); err != nil {
		return err
	}
	if err := checkArchiveNames(dir, archives); err != nil {
		return err
	}
	for _, name := range archives {
		if err := checkArchive(filepath.Join(dir, name)); err != nil {
			return err
		}
	}
	if err := checkChecksums(dir, meta.Version, archives); err != nil {
		return err
	}
	if err := checkNativeProvenance(dir, meta); err != nil {
		return err
	}
	return nil
}

func readMetadata(path string) (metadata, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return metadata{}, fmt.Errorf("read release metadata: %w", err)
	}
	var result metadata
	if err := json.Unmarshal(data, &result); err != nil {
		return metadata{}, fmt.Errorf("parse release metadata: %w", err)
	}
	if result.Version == "" || result.Commit == "" || result.Date.IsZero() {
		return metadata{}, errors.New("release metadata is missing version, commit, or date")
	}
	return result, nil
}

func expectedArchives(version string) []string {
	return []string{
		fmt.Sprintf("things_%s_linux_amd64.tar.gz", version),
		fmt.Sprintf("things_%s_linux_arm64.tar.gz", version),
		fmt.Sprintf("things_%s_macos_amd64.tar.gz", version),
		fmt.Sprintf("things_%s_macos_arm64.tar.gz", version),
	}
}

func checkPublicArtifacts(dir, version string, archives []string) error {
	configData, err := os.ReadFile(filepath.Join(dir, "config.yaml"))
	if err != nil {
		return fmt.Errorf("read GoReleaser config output: %w", err)
	}
	var config releaseConfig
	if err := yaml.Unmarshal(configData, &config); err != nil {
		return fmt.Errorf("parse GoReleaser config output: %w", err)
	}
	if couldBeTrue(config.Release.Disable) {
		return errors.New("GoReleaser release.disable would prevent publication")
	}
	if couldBeTrue(config.Release.SkipUpload) {
		return errors.New("GoReleaser release.skip_upload would omit release assets")
	}
	if len(config.Release.IDs) > 0 {
		return errors.New("GoReleaser release.ids may change the public artifact set")
	}
	if len(config.Release.ExtraFiles) > 0 {
		return errors.New("GoReleaser release.extra_files would add public artifacts")
	}
	if config.Release.IncludeMeta {
		return errors.New("GoReleaser release.include_meta would publish internal metadata")
	}

	artifactData, err := os.ReadFile(filepath.Join(dir, "artifacts.json"))
	if err != nil {
		return fmt.Errorf("read GoReleaser artifact output: %w", err)
	}
	var artifacts []artifact
	if err := json.Unmarshal(artifactData, &artifacts); err != nil {
		return fmt.Errorf("parse GoReleaser artifact output: %w", err)
	}

	expected := make(map[string]int, len(archives)+1)
	for _, archive := range archives {
		expected[archive] = goreleaserArchiveArtifact
	}
	expected[fmt.Sprintf("things_%s_checksums.txt", version)] = goreleaserChecksumArtifact

	for _, built := range artifacts {
		switch built.InternalType {
		case goreleaserBinaryArtifact, goreleaserMetadataArtifact:
			continue
		}
		wantType, ok := expected[built.Name]
		if !ok || built.InternalType != wantType {
			return fmt.Errorf(
				"public release artifacts include unexpected %q (GoReleaser internal type %d)",
				built.Name,
				built.InternalType,
			)
		}
		delete(expected, built.Name)
	}
	if len(expected) > 0 {
		missing := make([]string, 0, len(expected))
		for name := range expected {
			missing = append(missing, name)
		}
		slices.Sort(missing)
		return fmt.Errorf("public release artifacts are missing %v", missing)
	}
	return nil
}

// couldBeTrue reports whether a GoReleaser boolean setting might resolve to
// true at release time. These settings hold template strings, so writing
// `disable: false` in .goreleaser.yaml arrives here as "false", not as an empty
// value — an emptiness check would reject the release for saying "definitely
// publish". Only the literal forms strconv.ParseBool reads as false are safe to
// accept; an unresolved template could evaluate either way.
func couldBeTrue(value string) bool {
	switch value {
	case "", "0", "f", "F", "false", "FALSE", "False":
		return false
	}
	return true
}

func checkArchiveNames(dir string, expected []string) error {
	matches, err := filepath.Glob(filepath.Join(dir, "*.tar.gz"))
	if err != nil {
		return fmt.Errorf("list release archives: %w", err)
	}
	actual := make([]string, 0, len(matches))
	for _, match := range matches {
		actual = append(actual, filepath.Base(match))
	}
	slices.Sort(actual)
	if !slices.Equal(expected, actual) {
		return fmt.Errorf("release archives = %v, want %v", actual, expected)
	}
	return nil
}

func checkArchive(path string) error {
	archive, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("open %s: %w", filepath.Base(path), err)
	}
	defer archive.Close()

	compressed, err := gzip.NewReader(archive)
	if err != nil {
		return fmt.Errorf("read %s: %w", filepath.Base(path), err)
	}
	defer compressed.Close()

	reader := tar.NewReader(compressed)
	header, err := reader.Next()
	if err != nil {
		return fmt.Errorf("read %s contents: %w", filepath.Base(path), err)
	}
	if header.Name != "things" || !header.FileInfo().Mode().IsRegular() || header.Mode&0o111 == 0 {
		return fmt.Errorf("%s must contain one executable root-level things file", filepath.Base(path))
	}
	if _, err := reader.Next(); !errors.Is(err, io.EOF) {
		return fmt.Errorf("%s must contain only the things executable", filepath.Base(path))
	}
	if _, err := io.Copy(io.Discard, compressed); err != nil {
		return fmt.Errorf("read %s compressed data: %w", filepath.Base(path), err)
	}
	return nil
}

func checkChecksums(dir, version string, archives []string) error {
	name := fmt.Sprintf("things_%s_checksums.txt", version)
	data, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return fmt.Errorf("read %s: %w", name, err)
	}

	entries := map[string]string{}
	for line := range strings.Lines(string(data)) {
		fields := strings.Fields(line)
		if len(fields) != 2 {
			return fmt.Errorf("invalid checksum line %q", strings.TrimSpace(line))
		}
		if _, exists := entries[fields[1]]; exists {
			return fmt.Errorf("duplicate checksum for %s", fields[1])
		}
		entries[fields[1]] = fields[0]
	}
	if len(entries) != len(archives) {
		return fmt.Errorf("checksum entries = %d, want %d", len(entries), len(archives))
	}
	for _, archive := range archives {
		want, ok := entries[archive]
		if !ok {
			return fmt.Errorf("checksum missing %s", archive)
		}
		if _, err := hex.DecodeString(want); err != nil || len(want) != sha256.Size*2 {
			return fmt.Errorf("invalid SHA-256 checksum for %s", archive)
		}
		data, err := os.ReadFile(filepath.Join(dir, archive))
		if err != nil {
			return fmt.Errorf("read %s: %w", archive, err)
		}
		got := fmt.Sprintf("%x", sha256.Sum256(data))
		if got != want {
			return fmt.Errorf("checksum mismatch for %s", archive)
		}
	}
	return nil
}

func checkNativeProvenance(dir string, meta metadata) error {
	return checkNativeProvenanceWithin(dir, meta, nativeVersionTimeout)
}

func checkNativeProvenanceWithin(dir string, meta metadata, timeout time.Duration) error {
	osName := runtime.GOOS
	if osName == "darwin" {
		osName = "macos"
	}
	archive := filepath.Join(dir, fmt.Sprintf("things_%s_%s_%s.tar.gz", meta.Version, osName, runtime.GOARCH))
	tempDir, err := os.MkdirTemp("", "things-release-check-")
	if err != nil {
		return fmt.Errorf("create provenance check directory: %w", err)
	}
	defer os.RemoveAll(tempDir)

	binary := filepath.Join(tempDir, "things")
	if err := extractBinary(archive, binary); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "version")
	output := &boundedBuffer{limit: maxVersionOutput}
	cmd.Stdout = output
	cmd.Stderr = output
	err = cmd.Run()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("packaged things version timed out after %s%s", timeout, output.suffix())
	}
	if err != nil {
		return fmt.Errorf("run packaged things version: %w%s", err, output.suffix())
	}
	if output.truncated {
		return fmt.Errorf("packaged things version output exceeded %d bytes and was truncated", output.limit)
	}
	want := fmt.Sprintf(
		"things %s (%s, built %s, %s/%s)",
		strings.TrimPrefix(meta.Version, "v"),
		meta.Commit[:min(12, len(meta.Commit))],
		meta.Date.UTC().Format(time.RFC3339),
		runtime.GOOS,
		runtime.GOARCH,
	)
	if got := strings.TrimSpace(output.String()); got != want {
		return fmt.Errorf("packaged things version = %q, want %q", got, want)
	}
	return nil
}

type boundedBuffer struct {
	buffer    bytes.Buffer
	limit     int
	truncated bool
}

func (b *boundedBuffer) Write(data []byte) (int, error) {
	available := max(b.limit-b.buffer.Len(), 0)
	if len(data) > available {
		b.truncated = true
	}
	_, _ = b.buffer.Write(data[:min(len(data), available)])
	return len(data), nil
}

func (b *boundedBuffer) String() string {
	return b.buffer.String()
}

func (b *boundedBuffer) suffix() string {
	output := strings.TrimSpace(b.String())
	if b.truncated {
		return fmt.Sprintf(": %q (output truncated at %d bytes)", output, b.limit)
	}
	if output == "" {
		return ""
	}
	return fmt.Sprintf(": %q", output)
}

func extractBinary(archivePath, destination string) error {
	archive, err := os.Open(archivePath)
	if err != nil {
		return fmt.Errorf("open native archive: %w", err)
	}
	defer archive.Close()
	compressed, err := gzip.NewReader(archive)
	if err != nil {
		return fmt.Errorf("read native archive: %w", err)
	}
	defer compressed.Close()
	reader := tar.NewReader(compressed)
	header, err := reader.Next()
	if err != nil {
		return fmt.Errorf("read native binary: %w", err)
	}

	binary, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, header.FileInfo().Mode().Perm())
	if err != nil {
		return fmt.Errorf("create native binary: %w", err)
	}
	if _, err := io.Copy(binary, reader); err != nil {
		binary.Close()
		return fmt.Errorf("extract native binary: %w", err)
	}
	if err := binary.Close(); err != nil {
		return fmt.Errorf("close native binary: %w", err)
	}
	if _, err := reader.Next(); !errors.Is(err, io.EOF) {
		return fmt.Errorf("native archive must contain only the things executable")
	}
	if _, err := io.Copy(io.Discard, compressed); err != nil {
		return fmt.Errorf("read native archive compressed data: %w", err)
	}
	return nil
}
