package tui

import "github.com/charmbracelet/bubbles/key"

// KeyMap holds every key binding the TUI responds to. Exposing this as a
// struct (rather than scattered key.Binding constants) lets a future help
// view enumerate them, and gives tests a single place to assert behavior.
type KeyMap struct {
	Up        key.Binding
	Down      key.Binding
	Expand    key.Binding
	Collapse  key.Binding
	ToggleAll key.Binding
	Find      key.Binding
	ClearFind key.Binding
	Help      key.Binding
	Quit      key.Binding
	// ScrollUp/ScrollDown drive the detail viewport. They live on keys distinct
	// from Up/Down so j/k keep moving the tree cursor while the detail pane
	// scrolls on its own bindings.
	ScrollUp   key.Binding
	ScrollDown key.Binding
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
			key.WithKeys("enter", "l"),
			key.WithHelp("enter/l", "expand"),
		),
		Collapse: key.NewBinding(
			key.WithKeys("h"),
			key.WithHelp("h", "collapse"),
		),
		ToggleAll: key.NewBinding(
			key.WithKeys("a"),
			key.WithHelp("a", "show done/canceled"),
		),
		Find: key.NewBinding(
			key.WithKeys("/"),
			key.WithHelp("/", "find by title"),
		),
		ClearFind: key.NewBinding(
			key.WithKeys("esc"),
			key.WithHelp("esc", "clear find"),
		),
		Help: key.NewBinding(
			key.WithKeys("?"),
			key.WithHelp("?", "help"),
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
	}
}

// ShortHelp returns the bindings shown in the always-visible status bar.
func (k KeyMap) ShortHelp() []key.Binding {
	return []key.Binding{k.Up, k.Down, k.Expand, k.Collapse, k.ToggleAll, k.Find, k.Help, k.Quit}
}
