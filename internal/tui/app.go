// Package tui is the read-only terminal UI for things (`things tui`).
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
	forest    []*db.TreeNode
	watermark string
}

type errMsg struct{ err error }

type detailMsg struct {
	id    string
	thing db.Thing
	plans []db.Thing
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
}

func New(ctx context.Context, database *db.DB) Model {
	styles := DefaultStyles()
	keys := DefaultKeyMap()
	return Model{
		ctx:      ctx,
		database: database,
		tree:     NewTreePanel(styles, keys),
		detail:   NewDetailPanel(styles),
		styles:   styles,
		keys:     keys,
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
		// App-level keys first; tree gets everything else.
		switch msg.String() {
		case "q", "ctrl+c":
			return m, tea.Quit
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
		if newID != "" && newID != m.selID {
			cmd = m.loadDetail(newID)
		} else if newID != "" {
			// Same selection but data changed; refresh detail with latest thing.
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
		m.detail.SetData(msg.thing, msg.plans, m.titleLookup)
		return m, nil

	case errMsg:
		m.err = msg.err
		return m, nil
	}
	return m, nil
}

// loadDetail fetches thing + ancestor plans for the given ID off the main
// goroutine; result arrives as a detailMsg.
func (m Model) loadDetail(id string) tea.Cmd {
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
		return detailMsg{id: id, thing: thing, plans: plans}
	}
}

// titleLookup resolves an ID to a thing's title using the cached forest.
// Returns "" if the ID isn't in the forest (rare: only if it was deleted
// since the last refresh).
func (m Model) titleLookup(id string) string {
	if t, ok := m.findThing(id); ok {
		return t.Title
	}
	return ""
}

func (m Model) leftWidth() int {
	w := m.width * 6 / 10
	if w < 1 {
		w = 1
	}
	return w
}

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
	statusBar := m.styles.Dim.Render("j/k move  enter/l expand  h collapse  q quit  ? help")
	return lipgloss.JoinVertical(lipgloss.Left, body, statusBar)
}

func (m Model) findThing(id string) (db.Thing, bool) {
	var walk func(nodes []*db.TreeNode) (db.Thing, bool)
	walk = func(nodes []*db.TreeNode) (db.Thing, bool) {
		for _, n := range nodes {
			if n.Thing.ID == id {
				return n.Thing, true
			}
			if t, ok := walk(n.Children); ok {
				return t, true
			}
		}
		return db.Thing{}, false
	}
	return walk(m.forest)
}
