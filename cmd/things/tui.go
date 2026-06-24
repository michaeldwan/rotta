package main

import (
	"context"
	"fmt"
	"os"
	"strings"

	tea "github.com/charmbracelet/bubbletea"
	"golang.org/x/term"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/tui"
)

// TuiCmd launches the read-only terminal UI. Exits without error if stdout
// is not a TTY so non-interactive callers (CI, pipes) don't hang.
type TuiCmd struct{}

func (c *TuiCmd) Run(ctx context.Context, database *db.DB) error {
	if !term.IsTerminal(int(os.Stdout.Fd())) {
		fmt.Fprintln(os.Stderr, "things tui requires a terminal (stdout is not a TTY)")
		return nil
	}
	// Resolve the project for the header's context label only. The TUI view is
	// unscoped (view.Forest loads every project), so an unresolved project is not
	// fatal here — the header just omits the label and shows the all-projects
	// scope.
	var scopeLabel string
	if r, err := project.Resolve(project.Env{}); err == nil {
		scopeLabel = strings.Join(r.IDs(), ", ")
	}
	p := tea.NewProgram(tui.New(ctx, database, scopeLabel),
		tea.WithAltScreen(),
		tea.WithContext(ctx),
	)
	_, err := p.Run()
	return err
}
