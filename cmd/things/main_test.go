package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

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
		{name: "facets", command: "facets", want: true},
		{name: "tui", command: "tui", want: false},
		{name: "web", command: "web", want: false},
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
