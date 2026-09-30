package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestFormatVersion(t *testing.T) {
	tests := []struct {
		name string
		data versionData
		want string
	}{
		{
			name: "release provenance",
			data: versionData{
				release:  true,
				version:  "v2026.07.02",
				revision: "0123456789abcdef",
				builtAt:  "2026-07-15T12:00:00-07:00",
				goos:     "darwin",
				goarch:   "arm64",
			},
			want: "things 2026.07.02 (0123456789ab, built 2026-07-15T19:00:00Z, darwin/arm64)",
		},
		{
			name: "development commit",
			data: versionData{
				metadata: versionMetadata{
					revision:   "fedcba9876543210",
					commitTime: "2026-07-14T10:00:00Z",
					modified:   true,
				},
				goos:   "darwin",
				goarch: "arm64",
			},
			want: "things fedcba987654-dirty (2026-07-14T10:00:00Z, darwin/arm64)",
		},
		{
			name: "development without VCS metadata",
			data: versionData{
				metadata: versionMetadata{moduleVersion: "(devel)"},
				goos:     "darwin",
				goarch:   "arm64",
			},
			want: "things (devel) (darwin/arm64)",
		},
		{
			name: "release build time that isn't RFC 3339 passes through",
			data: versionData{
				release:  true,
				version:  "v2026.07.02",
				revision: "0123456789abcdef",
				builtAt:  "sometime",
				goos:     "linux",
				goarch:   "amd64",
			},
			want: "things 2026.07.02 (0123456789ab, built sometime, linux/amd64)",
		},
		{
			name: "release tag without injected metadata falls back",
			data: versionData{
				release: true,
				metadata: versionMetadata{
					revision:   "0123456789abcdef",
					commitTime: "2026-07-14T10:00:00Z",
				},
				goos:   "darwin",
				goarch: "arm64",
			},
			want: "things 0123456789ab (2026-07-14T10:00:00Z, darwin/arm64)",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := formatVersion(tt.data)
			assert.Equal(t, tt.want, got)
		})
	}
}

func TestTriggersBackup(t *testing.T) {
	tests := []struct {
		name    string
		command string
		want    bool
	}{
		{name: "new", command: "new <title>", want: true},
		{name: "comment", command: "comment <id>", want: true},
		{name: "show", command: "show <id>", want: true},
		{name: "list", command: "list", want: true},
		{name: "update", command: "update <id>", want: true},
		{name: "delete", command: "delete <id>", want: true},
		{name: "link", command: "link <a> <b>", want: true},
		{name: "unlink", command: "unlink <a> <b>", want: true},
		{name: "apply", command: "apply", want: true},
		{name: "tree", command: "tree <id>", want: true},
		{name: "ready", command: "ready", want: true},
		{name: "web", command: "web", want: false},
		{name: "serve", command: "serve", want: false},
		{name: "backup", command: "backup", want: false},
		{name: "backup create", command: "backup create", want: false},
		{name: "version", command: "version", want: false},
		{name: "setup", command: "setup", want: false},
		{name: "empty", command: "", want: false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.want, triggersBackup(tt.command))
		})
	}
}
