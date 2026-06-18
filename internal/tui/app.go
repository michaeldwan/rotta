// Package tui is the read-only terminal UI for things (`things tui`).
package tui

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/charmbracelet/bubbles/key"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
)

// pollInterval is how often the data poll checks the change-detection watermark,
// so a committed change (local or synced) reaches the view within ~500ms. This is
// a load cadence: it only touches the DB and reloads when the watermark advanced.
const pollInterval = 500 * time.Millisecond

// redrawInterval is how often the view re-renders to keep relative timestamps
// ("2m ago") current while the data is unchanged. This is a draw cadence: it
// touches no DB, only re-formats in-memory data. Bubble Tea is retained-mode, so
// without this tick the displayed times freeze between data changes. Relative
// times step by the minute, so this stays well under a minute.
const redrawInterval = 30 * time.Second

// focusTarget identifies which pane owns directional keys. The tree is focused
// on startup; Enter/Tab move focus to the detail, Esc/Tab return it to the tree.
type focusTarget int

const (
	focusTree focusTarget = iota
	focusDetail
)

// tickMsg drives the data poll (watermark check, load on change). redrawMsg
// drives the time-refresh redraw (re-render in place, no DB). They run on
// separate ticks because loading and drawing are independent: a load always
// redraws, but a redraw must also fire on its own when only the clock advanced.
type tickMsg struct{}
type redrawMsg struct{}

type dataMsg struct {
	forest    []*db.TreeNode
	watermark int64
}

type errMsg struct{ err error }

type detailMsg struct {
	id   string
	data detailData
	// restoreOffset, when set, carries a scroll offset to re-apply when this
	// load lands — used by an Esc-pop to restore the popped subject's position.
	// The pointer distinguishes "restore to this offset" (a pop) from "leave
	// scroll as-is" (a fresh dive or background refresh).
	restoreOffset *int
}

// detailGoneMsg reports that a detail load found no such thing — the subject was
// deleted (or synced away) before its load ran. The pane abandons the dive back
// to the tree selection rather than surfacing a full-screen error.
type detailGoneMsg struct{ id string }

// diveFrame is one entry of the detail-pane back-stack: the subject the dive
// stepped away from and its scroll offset, captured on push and restored on pop.
type diveFrame struct {
	thingID      string
	scrollOffset int
}

// Model is the root Bubble Tea model.
type Model struct {
	ctx       context.Context
	database  *db.DB
	width     int
	height    int
	watermark int64
	tree      TreePanel
	detail    DetailPanel
	selID     string
	// detailID is the detail pane's subject — the thing the pane is showing.
	// It equals the tree selection (selID) when the dive stack is empty, and
	// becomes the dived target while diving. The detailMsg stale-guard keys on
	// detailID (not selID) so a dived load — whose subject is off the tree
	// cursor — is not dropped as stale.
	detailID string
	// diveStack is the detail-pane back-stack. Enter on a focused edge pushes the
	// current subject + scroll; Esc pops back to it. Empty stack means the pane
	// tracks the tree selection; a non-empty stack means a dive is active.
	diveStack []diveFrame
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
	// showHelp toggles the `?` key-help overlay, scoped to the focused pane.
	// While it's open Esc closes it ahead of the Back chain.
	showHelp bool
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
		// -1 can't equal any real PRAGMA data_version, so the first refresh always
		// loads the forest even before any change has been observed.
		watermark: -1,
	}
}

func (m Model) Init() tea.Cmd {
	return tea.Batch(m.refresh(), tickCmd(), redrawCmd())
}

func tickCmd() tea.Cmd {
	return tea.Tick(pollInterval, func(time.Time) tea.Msg { return tickMsg{} })
}

func redrawCmd() tea.Cmd {
	return tea.Tick(redrawInterval, func(time.Time) tea.Msg { return redrawMsg{} })
}

// refresh polls the change-detection watermark and reloads the forest only when
// it advances. The watermark is SQLite's data_version (see db.DB.DataVersion): it
// moves on any other-connection commit — including a sync merge that imports rows
// with older updated_at timestamps — so a reload fires for every local dataset
// change across every table the view reads, which a MAX(updated_at) watermark
// could not detect.
func (m Model) refresh() tea.Cmd {
	// The closure captures m.watermark by value, so two ticks ~500ms apart can
	// both load before the first dataMsg is applied. That's harmless: dataMsg
	// handling is idempotent (SetForest re-selects by ID) and LoadForest returns
	// the whole current forest, so an out-of-order landing can't show stale data.
	return func() tea.Msg {
		wm, err := m.database.DataVersion(m.ctx)
		if err != nil {
			return errMsg{fmt.Errorf("refresh: %w", err)}
		}
		if wm == m.watermark {
			return nil
		}
		conn, err := m.database.Conn(m.ctx)
		if err != nil {
			return errMsg{fmt.Errorf("refresh: %w", err)}
		}
		defer m.database.Put(conn)

		forest, err := db.LoadForest(conn)
		if err != nil {
			return errMsg{fmt.Errorf("refresh: %w", err)}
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

	case redrawMsg:
		// Re-render the time-bearing pane so relative timestamps advance even when
		// no data changed; Bubble Tea won't repaint retained content on its own.
		// Re-arm regardless. When no minute has rolled over the re-rendered string
		// is identical and the renderer skips the terminal write — only the cheap
		// in-memory re-format is paid.
		m.detail.RefreshTimes()
		return m, redrawCmd()

	case dataMsg:
		m.forest = msg.forest
		m.watermark = msg.watermark
		m.tree.SetForest(msg.forest)
		newID := m.tree.SelectedID()
		m.selID = newID
		// While a dive is active the pane's subject is off the tree cursor: reload
		// the current subject (detailID), not the selection, and never reset its
		// scroll. With an empty stack the subject tracks the cursor as before.
		if len(m.diveStack) > 0 {
			if m.detailID != "" {
				return m, m.loadDetail(m.detailID)
			}
			return m, nil
		}
		m.detailID = newID
		if newID == "" {
			m.detail.Clear()
			return m, nil
		}
		// Reload the detail whenever a selection exists: either it changed, or the
		// data did. loadDetail reads the tree's rollup for the row, so call it
		// after SetForest has rebuilt the rows.
		return m, m.loadDetail(newID)

	case SelectionChangedMsg:
		m.selID = msg.ID
		// Moving the tree cursor abandons any active dive and re-roots the pane on
		// the new selection.
		m.diveStack = nil
		m.detailID = msg.ID
		return m, m.loadDetail(msg.ID)

	case detailMsg:
		if msg.id != m.detailID {
			return m, nil // subject moved on; ignore stale load
		}
		if msg.restoreOffset != nil {
			m.detail.SetDataAtOffset(msg.data, *msg.restoreOffset)
		} else {
			m.detail.SetData(msg.data)
		}
		return m, nil

	case detailGoneMsg:
		if msg.id != m.detailID {
			return m, nil // subject moved on; the gone load is stale
		}
		// The subject vanished. Abandon any dive and fall back to the tree cursor:
		// re-root on it and reload, or clear the pane when nothing is selected.
		m.diveStack = nil
		m.detailID = m.selID
		if m.selID == "" {
			m.detail.Clear()
			return m, nil
		}
		return m, m.loadDetail(m.selID)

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

	// The help overlay claims `?` and Esc above the rest of the chain so Esc
	// doesn't pop a dive or clear a filter while the reader is just reading keys.
	// `?` is inert while finding — the rune belongs to the query, like the `q` guard.
	if m.showHelp {
		if key.Matches(msg, m.keys.Help) || key.Matches(msg, m.keys.Back) {
			m.showHelp = false
			return m, nil
		}
		// While help is up, swallow other keys so the view underneath stays put.
		return m, nil
	}
	if !m.tree.Finding() && key.Matches(msg, m.keys.Help) {
		m.showHelp = true
		return m, nil
	}

	// Focus keys (Enter/Tab/Esc) are inert while the find overlay is open: Esc is
	// owned by the find (clear), and Enter/Tab must not change focus mid-query.
	if !m.tree.Finding() {
		if key.Matches(msg, m.keys.Focus) {
			// Enter on a focused structured edge dives into its target; otherwise it
			// just moves focus from the tree to the detail pane.
			if m.focus == focusDetail {
				if target, ok := m.detail.FocusedTarget(); ok {
					return m.dive(target)
				}
			}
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
	// moves), the detail when focusDetail. In the detail, up/down drive the unified
	// motion — scroll plain content, land focus on structured edges as they come
	// into reach — via MoveFocus; the tree cursor is frozen.
	if m.focus == focusDetail && !m.tree.Finding() {
		if key.Matches(msg, m.keys.Up) {
			m.detail = m.detail.MoveFocus(false)
			return m, nil
		}
		if key.Matches(msg, m.keys.Down) {
			m.detail = m.detail.MoveFocus(true)
			return m, nil
		}
		var cmd tea.Cmd
		m.detail, cmd = m.detail.Update(msg)
		return m, cmd
	}
	var cmd tea.Cmd
	m.tree, cmd = m.tree.Update(msg)
	return m, cmd
}

// handleBack resolves the Back key (Esc) as "step out one layer". Precedence: a
// non-empty dive stack pops first (Esc steps back one dive level), then a
// focused detail returns focus to the tree, then a committed find filter is
// cleared back to the default list. An open filter input claims Esc upstream
// by routing it to the tree, which clears the query.
func (m Model) handleBack() (tea.Model, tea.Cmd) {
	// A non-empty dive stack pops first: Esc steps back one dive level, restoring
	// the previous subject and its scroll offset. The restore is async — popping
	// triggers a reload of the previous subject, and SetDataAtOffset re-applies
	// the saved offset when that subject's detailMsg lands.
	if len(m.diveStack) > 0 {
		frame := m.diveStack[len(m.diveStack)-1]
		m.diveStack = m.diveStack[:len(m.diveStack)-1]
		m.detailID = frame.thingID
		offset := frame.scrollOffset
		return m, m.loadDetailRestoring(frame.thingID, &offset)
	}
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

// dive pushes the current detail subject and its scroll offset onto the back-
// stack, then re-roots the pane on the edge target. The target loads fresh
// (scroll resets to top via SetData, since its ID differs from the prior
// subject). The tree cursor does not move — Esc-ing all the way out lands the
// reader exactly where they started.
func (m Model) dive(target string) (tea.Model, tea.Cmd) {
	m.diveStack = append(m.diveStack, diveFrame{
		thingID:      m.detailID,
		scrollOffset: m.detail.Offset(),
	})
	m.detailID = target
	return m, m.loadDetail(target)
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
	return m.loadDetailRestoring(id, nil)
}

// loadDetailRestoring is loadDetail with an optional scroll offset to re-apply
// when the load lands (an Esc-pop carries the popped subject's saved offset).
// The child-progress rollup is only stitched on when the subject is the tree
// cursor; for a dived (off-cursor) subject the tree's rollup keys off the cursor
// and would describe a different thing, so the dived subject's progress line is
// omitted (v1-acceptable).
func (m Model) loadDetailRestoring(id string, restoreOffset *int) tea.Cmd {
	var done, total int
	var hasChildren bool
	if id == m.tree.SelectedID() {
		done, total, hasChildren = m.tree.SelectedProgress()
	}
	return func() tea.Msg {
		conn, err := m.database.Conn(m.ctx)
		if err != nil {
			return errMsg{fmt.Errorf("load detail %s: %w", id, err)}
		}
		defer m.database.Put(conn)

		thing, err := db.GetThing(conn, id)
		if err != nil {
			// A subject that no longer exists (deleted/synced away mid-dive) is not
			// a fatal UI error — it's a signal to abandon the dive, not paint the
			// whole screen as an error. Other errors still surface as errMsg.
			var nf *db.NotFoundError
			if errors.As(err, &nf) {
				return detailGoneMsg{id: id}
			}
			return errMsg{fmt.Errorf("load detail %s: %w", id, err)}
		}
		plans, err := db.WalkPlanAncestors(conn, id)
		if err != nil {
			return errMsg{fmt.Errorf("load detail %s: %w", id, err)}
		}
		ownComments, err := db.GetOwnComments(conn, id)
		if err != nil {
			return errMsg{fmt.Errorf("load detail %s: %w", id, err)}
		}
		ancestorComments, err := db.GetAncestorComments(conn, id)
		if err != nil {
			return errMsg{fmt.Errorf("load detail %s: %w", id, err)}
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
		return detailMsg{id: id, data: data, restoreOffset: restoreOffset}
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

	// The help overlay replaces the body, so skip the tree/detail render entirely
	// when it's open rather than building panes that get discarded.
	var body string
	if m.showHelp {
		body = renderHelpOverlay(m.styles, m.keys, m.focus, m.width, h)
	} else {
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
		body = lipgloss.JoinHorizontal(lipgloss.Top, left, right)
	}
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
