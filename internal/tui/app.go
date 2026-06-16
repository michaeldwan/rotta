// Package tui is the read-only terminal UI for things (`things tui`).
package tui

import (
	"context"
	"fmt"
	"time"

	"github.com/charmbracelet/bubbles/key"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
)

const pollInterval = 500 * time.Millisecond

type tickMsg struct{}

type dataMsg struct {
	forest    []*db.TreeNode
	watermark string
}

type errMsg struct{ err error }

type detailMsg struct {
	id   string
	data detailData
}

// Model is the root Bubble Tea model.
type Model struct {
	ctx       context.Context
	database  *db.DB
	width     int
	height    int
	watermark string
	tree      TreePanel
	detail    DetailPanel
	selID     string
	forest    []*db.TreeNode
	err       error
	styles    Styles
	keys      KeyMap
	// scopeLabel is the project the CLI resolves from cwd/config/git remote,
	// shown in the header as context. It does not filter the view — LoadForest
	// loads every project — so the header labels the in-view scope separately.
	scopeLabel string
}

// New builds the root model. scopeLabel is the resolved project shown in the
// header for context; pass "" when no project resolves.
func New(ctx context.Context, database *db.DB, scopeLabel string) Model {
	styles := DefaultStyles()
	keys := DefaultKeyMap()
	return Model{
		ctx:        ctx,
		database:   database,
		tree:       NewTreePanel(styles, keys),
		detail:     NewDetailPanelWithKeys(styles, keys),
		styles:     styles,
		keys:       keys,
		scopeLabel: scopeLabel,
	}
}

func (m Model) Init() tea.Cmd {
	return tea.Batch(m.refresh(), tickCmd())
}

func tickCmd() tea.Cmd {
	return tea.Tick(pollInterval, func(time.Time) tea.Msg { return tickMsg{} })
}

// refresh checks the watermark and re-queries the forest only if changed.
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
		forest, err := db.LoadForest(conn)
		if err != nil {
			return errMsg{err}
		}
		return dataMsg{forest: forest, watermark: wm}
	}
}

func (m Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
		m.tree.SetSize(m.leftWidth(), m.contentHeight())
		m.detail.SetSize(m.width-m.leftWidth(), m.contentHeight())
		return m, nil

	case tea.KeyMsg:
		// App-level keys first; tree gets everything else. While the tree's find
		// overlay is open, the single-rune "q" must reach the text input instead
		// of quitting — only ctrl+c quits unconditionally.
		switch msg.String() {
		case "ctrl+c":
			return m, tea.Quit
		case "q":
			if !m.tree.Finding() {
				return m, tea.Quit
			}
		}
		// Detail scroll keys drive the right pane; everything else drives the tree.
		// While the find overlay is open, keystrokes belong to the query, so the
		// detail must not steal them.
		if !m.tree.Finding() && (key.Matches(msg, m.keys.ScrollUp) || key.Matches(msg, m.keys.ScrollDown)) {
			var cmd tea.Cmd
			m.detail, cmd = m.detail.Update(msg)
			return m, cmd
		}
		var cmd tea.Cmd
		m.tree, cmd = m.tree.Update(msg)
		return m, cmd

	case tickMsg:
		return m, tea.Batch(m.refresh(), tickCmd())

	case dataMsg:
		m.forest = msg.forest
		m.watermark = msg.watermark
		m.tree.SetForest(msg.forest)
		newID := m.tree.SelectedID()
		var cmd tea.Cmd
		// Reload the detail whenever a selection exists: either it changed, or the
		// data did. loadDetail reads the tree's rollup for the row, so call it
		// after SetForest has rebuilt the rows.
		if newID != "" {
			cmd = m.loadDetail(newID)
		}
		m.selID = newID
		if newID == "" {
			m.detail.Clear()
		}
		return m, cmd

	case SelectionChangedMsg:
		m.selID = msg.ID
		return m, m.loadDetail(msg.ID)

	case detailMsg:
		if msg.id != m.selID {
			return m, nil // selection moved on; ignore stale load
		}
		m.detail.SetData(msg.data)
		return m, nil

	case errMsg:
		m.err = msg.err
		return m, nil
	}
	return m, nil
}

// loadDetail assembles the full detail view for the given ID off the main
// goroutine; result arrives as a detailMsg. It mirrors cmd/things/show.go's
// buildShowResponse — GetThing, GetOwnComments, GetAncestorComments,
// WalkPlanAncestors — so the pane is a view atop `things show`. The child
// progress rollup is read from the tree here (on the main goroutine) and carried
// into the async fetch, reusing the count the tree already computed.
func (m Model) loadDetail(id string) tea.Cmd {
	done, total, hasChildren := m.tree.SelectedProgress()
	return func() tea.Msg {
		conn, err := m.database.Conn(m.ctx)
		if err != nil {
			return errMsg{err}
		}
		defer m.database.Put(conn)

		thing, err := db.GetThing(conn, id)
		if err != nil {
			return errMsg{err}
		}
		plans, err := db.WalkPlanAncestors(conn, id)
		if err != nil {
			return errMsg{err}
		}
		ownComments, err := db.GetOwnComments(conn, id)
		if err != nil {
			return errMsg{err}
		}
		ancestorComments, err := db.GetAncestorComments(conn, id)
		if err != nil {
			return errMsg{err}
		}

		data := detailData{
			thing:       thing,
			doneDesc:    done,
			totalDesc:   total,
			hasChildren: hasChildren,
		}
		for _, c := range ownComments {
			data.comments = append(data.comments, commentItem{
				ID: c.ID, Body: c.Body,
				CreatedAt: c.CreatedAt, CreatedBy: c.CreatedBy, Session: c.Session,
			})
		}
		// Ancestor plan bodies first (the inherited framing), then ancestor
		// comments — same ordering buildShowResponse uses for inherited_context.
		for _, pl := range plans {
			data.inherited = append(data.inherited, inheritedItem{
				ID: pl.ID, Title: pl.Title, Body: pl.Body,
			})
		}
		for _, c := range ancestorComments {
			data.inherited = append(data.inherited, inheritedItem{
				ID: c.ID, Title: c.Title, Body: c.Body, Kind: "comment",
				CreatedAt: c.CreatedAt, CreatedBy: c.CreatedBy, Session: c.Session,
			})
		}
		return detailMsg{id: id, data: data}
	}
}

func (m Model) leftWidth() int {
	w := m.width * 6 / 10
	if w < 1 {
		w = 1
	}
	return w
}

// contentHeight is the height left for the tree/detail panes after the
// full-width header (1 line) is subtracted, so the panes fit within the window.
func (m Model) contentHeight() int {
	h := m.height - 1
	if h < 1 {
		h = 1
	}
	return h
}

func (m Model) View() string {
	if m.err != nil {
		return fmt.Sprintf("error: %s\n\n(q to quit)", m.err)
	}
	if m.width == 0 {
		return "loading…"
	}
	leftW := m.leftWidth()
	rightW := m.width - leftW
	h := m.contentHeight()

	leftStyle := lipgloss.NewStyle().Width(leftW).Height(h)
	rightStyle := lipgloss.NewStyle().Width(rightW).Height(h)

	body := lipgloss.JoinHorizontal(lipgloss.Top,
		leftStyle.Render(m.tree.View()),
		rightStyle.Render(m.detail.View()),
	)
	head := header(m.styles, m.keys, m.width, m.scopeLabel, m.tree.ShowAll())
	return lipgloss.JoinVertical(lipgloss.Left, head, body)
}
