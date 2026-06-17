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

// focusTarget identifies which pane owns directional keys. The tree is focused
// on startup; Enter/Tab move focus to the detail, Esc/Tab return it to the tree.
type focusTarget int

const (
	focusTree focusTarget = iota
	focusDetail
)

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
	// focus selects which pane owns directional keys (j/k/arrows). focusTree on
	// startup; Enter/Tab move it to focusDetail, Esc/Tab return it to focusTree.
	focus focusTarget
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
		return m.handleKey(msg)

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

// handleKey routes a keystroke. Quit and the focus keys (Enter/Tab/Esc) are
// resolved first, gated on the find overlay being closed; what's left is
// dispatched to the focused pane — the tree when focusTree, the detail when
// focusDetail.
func (m Model) handleKey(msg tea.KeyMsg) (tea.Model, tea.Cmd) {
	// App-level keys first. While the tree's find overlay is open, the single-rune
	// "q" must reach the text input instead of quitting — only ctrl+c quits
	// unconditionally.
	switch msg.String() {
	case "ctrl+c":
		return m, tea.Quit
	case "q":
		if !m.tree.Finding() {
			return m, tea.Quit
		}
	}

	// Focus keys (Enter/Tab/Esc) are inert while the find overlay is open: Esc is
	// owned by the find (clear), and Enter/Tab must not change focus mid-query.
	if !m.tree.Finding() {
		if key.Matches(msg, m.keys.Focus) {
			m.focus = focusDetail
			return m, nil
		}
		if key.Matches(msg, m.keys.ToggleFocus) {
			m.focus = m.toggleFocus()
			return m, nil
		}
		if key.Matches(msg, m.keys.Back) {
			return m.handleBack()
		}
	}

	// The dedicated scroll keys drive the detail pane in both focus states. While
	// the find overlay is open, keystrokes belong to the query, so the detail must
	// not steal them.
	if !m.tree.Finding() && (key.Matches(msg, m.keys.ScrollUp) || key.Matches(msg, m.keys.ScrollDown)) {
		var cmd tea.Cmd
		m.detail, cmd = m.detail.Update(msg)
		return m, cmd
	}

	// Directional keys go to the focused pane: the tree when focusTree (cursor
	// moves), the detail when focusDetail (viewport scrolls; the tree is frozen).
	if m.focus == focusDetail && !m.tree.Finding() {
		var cmd tea.Cmd
		m.detail, cmd = m.detail.Update(msg)
		return m, cmd
	}
	var cmd tea.Cmd
	m.tree, cmd = m.tree.Update(msg)
	return m, cmd
}

// handleBack resolves the Back key (Esc) as "step out one layer". Precedence: an
// open filter input claims it (handled upstream by routing Esc to the tree,
// which clears the input); a focused detail returns focus to the tree; otherwise,
// with no other layer active, a committed find filter is cleared back to the
// default list. A later task inserts a navigation stack ahead of the
// filter-clear so a stack pop wins first.
func (m Model) handleBack() (tea.Model, tea.Cmd) {
	if m.focus == focusDetail {
		m.focus = focusTree
		return m, nil
	}
	if m.tree.Query() != "" {
		cmd := m.tree.ClearQuery()
		return m, cmd
	}
	return m, nil
}

// toggleFocus flips focus between the two panes.
func (m Model) toggleFocus() focusTarget {
	if m.focus == focusTree {
		return focusDetail
	}
	return focusTree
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
	return max(m.width*6/10, 1)
}

// contentHeight is the height left for the tree/detail panes after the
// full-width header (1 line) and each pane's title row (1 line) are subtracted,
// so the panes fit within the window. The viewport and tree are sized to this,
// so the title bar never clips their content.
func (m Model) contentHeight() int {
	return max(m.height-2, 1)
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

	left := lipgloss.JoinVertical(lipgloss.Left,
		m.paneTitle("TREE", leftW, m.focus == focusTree),
		leftStyle.Render(m.tree.View()),
	)
	right := lipgloss.JoinVertical(lipgloss.Left,
		m.paneTitle("DETAIL", rightW, m.focus == focusDetail),
		rightStyle.Render(m.detail.View()),
	)
	body := lipgloss.JoinHorizontal(lipgloss.Top, left, right)
	head := header(m.styles, m.keys, m.width, m.scopeLabel, m.tree.ShowAll(),
		m.tree.Finding(), m.tree.FindView(), m.tree.Query())
	return lipgloss.JoinVertical(lipgloss.Left, head, body)
}

// paneTitle renders a pane's one-line title bar, padded to the pane width. The
// focused pane gets the accent style; the unfocused pane the dim one, so the
// active pane is visually distinct without a border that would shift layout.
func (m Model) paneTitle(label string, width int, focused bool) string {
	style := m.styles.PaneTitle
	if focused {
		style = m.styles.PaneTitleFocused
	}
	return lipgloss.NewStyle().Width(width).MaxWidth(width).Render(style.Render(label))
}
