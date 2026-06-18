package tui

import "github.com/charmbracelet/bubbles/key"

// KeyMap holds every key binding the TUI responds to. Exposing this as a
// struct (rather than scattered key.Binding constants) lets a future help
// view enumerate them, and gives tests a single place to assert behavior.
type KeyMap struct {
	Up         key.Binding
	Down       key.Binding
	Expand     key.Binding
	Collapse   key.Binding
	ToggleAll  key.Binding
	Find       key.Binding
	CommitFind key.Binding
	ClearFind  key.Binding
	Quit       key.Binding
	// Focus moves focus from the tree to the detail pane (Enter). ToggleFocus
	// (Tab) flips focus in both directions, and Back (Esc) returns focus to the
	// tree. They drive the master-detail focus model in app.go.
	Focus       key.Binding
	ToggleFocus key.Binding
	Back        key.Binding
	// ScrollUp/ScrollDown drive the detail viewport. They live on keys distinct
	// from Up/Down so j/k keep moving the tree cursor while the detail pane
	// scrolls on its own bindings.
	ScrollUp   key.Binding
	ScrollDown key.Binding
	// Help toggles the full-bindings overlay (?). It is advertised in ShortHelp
	// and enumerated by FullHelp like every other binding.
	Help key.Binding
}

// DefaultKeyMap is the v1 vim-flavored key layout from the plan.
func DefaultKeyMap() KeyMap {
	return KeyMap{
		Up: key.NewBinding(
			key.WithKeys("k", "up"),
			key.WithHelp("k/↑", "up"),
		),
		Down: key.NewBinding(
			key.WithKeys("j", "down"),
			key.WithHelp("j/↓", "down"),
		),
		Expand: key.NewBinding(
			key.WithKeys("l"),
			key.WithHelp("l", "expand"),
		),
		Collapse: key.NewBinding(
			key.WithKeys("h"),
			key.WithHelp("h", "collapse"),
		),
		Focus: key.NewBinding(
			key.WithKeys("enter"),
			key.WithHelp("enter", "focus detail"),
		),
		ToggleFocus: key.NewBinding(
			key.WithKeys("tab"),
			key.WithHelp("tab", "toggle pane"),
		),
		Back: key.NewBinding(
			key.WithKeys("esc"),
			key.WithHelp("esc", "back to tree"),
		),
		ToggleAll: key.NewBinding(
			key.WithKeys("a"),
			key.WithHelp("a", "show done/canceled"),
		),
		Find: key.NewBinding(
			key.WithKeys("/"),
			key.WithHelp("/", "find by title"),
		),
		CommitFind: key.NewBinding(
			key.WithKeys("enter"),
			key.WithHelp("enter", "commit find"),
		),
		ClearFind: key.NewBinding(
			key.WithKeys("esc"),
			key.WithHelp("esc", "clear find"),
		),
		Quit: key.NewBinding(
			key.WithKeys("q", "ctrl+c"),
			key.WithHelp("q", "quit"),
		),
		ScrollUp: key.NewBinding(
			key.WithKeys("ctrl+u", "pgup", "b"),
			key.WithHelp("ctrl+u/pgup", "scroll detail up"),
		),
		ScrollDown: key.NewBinding(
			key.WithKeys("ctrl+d", "pgdown", " "),
			key.WithHelp("ctrl+d/pgdn", "scroll detail down"),
		),
		Help: key.NewBinding(
			key.WithKeys("?"),
			key.WithHelp("?", "show keys"),
		),
	}
}

// ShortHelp returns the bindings shown in the always-visible header bar.
func (k KeyMap) ShortHelp() []key.Binding {
	return []key.Binding{k.Up, k.Down, k.Expand, k.Collapse, k.Focus, k.ToggleAll, k.Find, k.Help, k.Quit}
}

// helpScope marks which focus state(s) a HelpGroup belongs to, so the overlay's
// scoping is a property of the group data rather than a title-string match.
type helpScope int

const (
	// scopeTree groups apply only when the tree is focused; scopeDetail only when
	// the detail is; scopeBoth shows in either.
	scopeTree helpScope = iota
	scopeDetail
	scopeBoth
)

// shownFor reports whether a group with this scope is shown for the given focus.
func (sc helpScope) shownFor(focus focusTarget) bool {
	switch sc {
	case scopeBoth:
		return true
	case scopeDetail:
		return focus == focusDetail
	case scopeTree:
		return focus == focusTree
	default:
		return false
	}
}

// HelpGroup is a labeled set of bindings for the full-help overlay, tagged with
// the focus state it belongs to.
type HelpGroup struct {
	Title    string
	Scope    helpScope
	Bindings []key.Binding
}

// FullHelp returns the bindings grouped for the help overlay, each tagged with
// the focus it applies to. The Detail pane group includes the Enter-dive (Focus
// doubles as "dive into edge" once the detail is focused); the Filter group
// covers the find lifecycle and the show-all toggle; Global holds Quit and the
// help key itself and shows in both focus states.
func (k KeyMap) FullHelp() []HelpGroup {
	return []HelpGroup{
		{Title: "Navigation", Scope: scopeTree, Bindings: []key.Binding{k.Up, k.Down, k.Expand, k.Collapse}},
		{Title: "Detail pane", Scope: scopeDetail, Bindings: []key.Binding{k.Focus, k.ToggleFocus, k.Back, k.ScrollUp, k.ScrollDown}},
		{Title: "Filter", Scope: scopeTree, Bindings: []key.Binding{k.Find, k.CommitFind, k.ClearFind, k.ToggleAll}},
		{Title: "Global", Scope: scopeBoth, Bindings: []key.Binding{k.Quit, k.Help}},
	}
}
