// Package tui is the read-only terminal UI for things (`things tui`).
//
// The scaffold here wires up the Bubble Tea root model, window resize handling,
// 500ms polling tick with a max(updated_at) watermark, and a side-by-side
// panel layout. Tree and detail panels are stubbed; later tickets flesh them
// out as separate files (tree.go, detail.go).
package tui

import (
	"context"
	"fmt"
	"time"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
)

const pollInterval = 500 * time.Millisecond

type tickMsg struct{}

type dataMsg struct {
	roots     []db.Thing
	watermark string
}

type errMsg struct{ err error }

// Model is the root Bubble Tea model. It owns the DB pool handle, window
// dimensions, and the latest snapshot of root things plus the watermark used
// to detect changes between polls.
type Model struct {
	ctx       context.Context
	database  *db.DB
	width     int
	height    int
	watermark string
	roots     []db.Thing
	err       error
}

// New constructs the root model.
func New(ctx context.Context, database *db.DB) Model {
	return Model{ctx: ctx, database: database}
}

func (m Model) Init() tea.Cmd {
	return tea.Batch(m.refresh(), tickCmd())
}

func tickCmd() tea.Cmd {
	return tea.Tick(pollInterval, func(time.Time) tea.Msg { return tickMsg{} })
}

// refresh checks the watermark and re-queries roots only if changed.
func (m Model) refresh() tea.Cmd {
	return func() tea.Msg {
		conn, err := m.database.Conn(m.ctx)
		if err != nil {
			return errMsg{err}
		}
		defer m.database.Put(conn)

		wm, err := db.MaxUpdatedAt(conn)
		if err != nil {
			return errMsg{err}
		}
		if wm == m.watermark {
			return nil
		}
		roots, err := db.ListRootThings(conn)
		if err != nil {
			return errMsg{err}
		}
		return dataMsg{roots: roots, watermark: wm}
	}
}

func (m Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
		return m, nil
	case tea.KeyMsg:
		switch msg.String() {
		case "q", "ctrl+c":
			return m, tea.Quit
		}
	case tickMsg:
		return m, tea.Batch(m.refresh(), tickCmd())
	case dataMsg:
		m.roots = msg.roots
		m.watermark = msg.watermark
		return m, nil
	case errMsg:
		m.err = msg.err
		return m, nil
	}
	return m, nil
}

func (m Model) View() string {
	if m.err != nil {
		return fmt.Sprintf("error: %s\n\n(q to quit)", m.err)
	}
	if m.width == 0 {
		return "loading…"
	}
	// 60/40 split per plan; reserve one line for the status bar.
	contentHeight := m.height - 1
	if contentHeight < 1 {
		contentHeight = 1
	}
	leftWidth := m.width * 6 / 10
	rightWidth := m.width - leftWidth

	leftStyle := lipgloss.NewStyle().Width(leftWidth).Height(contentHeight)
	rightStyle := lipgloss.NewStyle().Width(rightWidth).Height(contentHeight)

	body := lipgloss.JoinHorizontal(lipgloss.Top,
		leftStyle.Render(m.renderTreeStub()),
		rightStyle.Render(m.renderDetailStub()),
	)
	statusBar := lipgloss.NewStyle().Faint(true).Render("q quit  ? help")
	return lipgloss.JoinVertical(lipgloss.Left, body, statusBar)
}

// renderTreeStub is a placeholder until tree.go lands.
func (m Model) renderTreeStub() string {
	if len(m.roots) == 0 {
		return "(no things)"
	}
	out := ""
	for _, t := range m.roots {
		id := t.ID
		if len(id) > 10 {
			id = id[:10]
		}
		out += fmt.Sprintf("• %s  %s\n", t.Title, id)
	}
	return out
}

// renderDetailStub is a placeholder until detail.go lands.
func (m Model) renderDetailStub() string {
	if len(m.roots) == 0 {
		return ""
	}
	t := m.roots[0]
	return fmt.Sprintf("%s\n%s\n\nstatus: %s\n\n%s", t.Title, t.ID, t.Status, t.Body)
}
