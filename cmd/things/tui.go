package main

import (
	"context"
	"fmt"
	"os"

	tea "github.com/charmbracelet/bubbletea"
	"golang.org/x/term"

	"github.com/michaeldwan/things/internal/db"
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
	p := tea.NewProgram(tui.New(ctx, database),
		tea.WithAltScreen(),
		tea.WithContext(ctx),
	)
	_, err := p.Run()
	return err
}
