# Handoff: `things` web dashboard redesign

## Overview

The `things` web dashboard (`web/` in the repo, SolidJS + CSS Modules, served by `things web`) is a read-mostly monitor over a local SQLite work graph. This handoff covers a full redesign of it: a single sorted work list, a document-style detail pane, a **focused dependency graph** that shows containment plus one level of upstream/downstream edges, light editing (status, priority, tags, comments, goal stamps), quick capture, and a unified search/jump palette.

The design is deliberately close to the existing information model — `plan` / `task` / `note`, derived `frontier`, goals as outcome+verification, claims, freshness — and does not invent new concepts. Where it needs data the API does not currently expose, that is called out under **API gaps**.

## About the design files

`Things Dashboard.dc.html` in this bundle is a **design reference written in HTML** — a prototype of intended layout, colour, type and behaviour. It is **not production code to copy**. It is a single streaming HTML document containing every iteration as a labelled section, newest first.

The task is to **recreate these designs in the existing `web/` app** using its established patterns: SolidJS components under `web/src/components/`, CSS Modules per component (`*.module.css`), design tokens as CSS custom properties in `web/src/styles/tokens.css`, routing/URL grammar in `web/src/route.ts`, data access in `web/src/api.ts`, and the flatten/derive helpers in `web/src/forest.ts`. Do not introduce a new framework, a CSS-in-JS layer, or a component library. The prototype uses inline styles purely because of how it was authored; the real implementation should use CSS Modules + tokens as the codebase already does.

**Read these first** to understand what exists today: `web/src/App.tsx` (shell, URL state, poll loop, keyboard routing), `web/src/components/Tree.tsx` (list rows), `web/src/components/Detail.tsx` (detail pane, goals, edges, comments), `web/src/components/ChipGroup.tsx`, `web/src/styles/tokens.css`, `web/src/forest.ts`, `docs/ARCHITECTURE.md`.

## Fidelity

**High fidelity.** Colours, type sizes, spacing, node geometry and interaction states are all specified below and are final unless noted. Recreate pixel-for-pixel, then substitute equivalents where the codebase already has a pattern (e.g. keep the existing `StatusControl` write path rather than writing a new one).

Two things are intentionally *not* final:
- The **jewel key row** under the graph in section 7a is designer annotation, not UI. Teach state through hover/tooltip instead.
- Which surfaces get the recoloured palette. See **Colour semantics** — this is a decision for the maintainer, because it diverges from the TUI.

## Which screen to build

`Things Dashboard — final.dc.html` holds exactly the six surfaces to build, labelled **A**–**F**, with no alternates or superseded iterations. Build all six.

| Screen | What it is |
|---|---|
| **A** | **Main screen** — header, sorted list, detail pane (graph → goals → body), right rail |
| **B** | **Focused graph, in the pane** — ~700px budget, dense nodes |
| **C** | **Focused graph, expanded** — seven tasks, three parallel, wide nodes |
| **D** | **Quick capture** — `n`, files a note by default |
| **E** | **Goal actions** — the per-goal `⋯` menu |
| **F** | **Graph specimen sheet** — every node type, state, topology, focus mode and edge case, with the geometry formula printed at the top. The implementation reference for the graph. |

Screen **A** already has screen **B**'s graph in place, so the two agree.

## Screens / views

### 1. Shell (section `5a`)

**Purpose:** monitor everything in one project; see what is running, what needs you, what is stuck.

**Layout:** full-viewport column.
- Header: fixed `height: 56px`, `padding: 0 20px`, `background: #161410`, `border-bottom: 1px solid #211e17`. Flex row, `gap: 14px`.
- Body: `display: grid; grid-template-columns: 460px minmax(0, 1fr); flex: 1 1 auto; min-height: 0; overflow: hidden`.
- List pane: `border-right: 1px solid #211e17; background: #161410`, inner scroll container `padding: 12px 8px 8px`, rows as a flex column with `gap: 3px`.
- Detail pane: `display: grid; grid-template-columns: minmax(0, 1fr) 280px`. Main column scrolls; right rail is `border-left: 1px solid #211e17; background: #161410; padding: 18px 16px`, flex column `gap: 20px`.

**Header components, left to right:**
| Component | Spec |
|---|---|
| Wordmark `things` | Newsreader 20px / 500 / `letter-spacing: -0.01em`, `#f2eee5` |
| Search+jump button | `flex: 1 1 auto; max-width: 560px; height: 34px; padding: 0 12px; background: #1a1815; border: 1px solid #2b2720; border-radius: 8px`. Contents: `⌕` (mono 12px, `#a09a8e`), label "Search, filter or jump…" (13.5px, `#a09a8e`), keycap `⌘K` (mono 11px `#7d776b`, `border: 1px solid #2b2720; border-radius: 4px; padding: 1px 5px`). Hover `border-color: #3d3729`. **This element and ⌘K open the same palette — there is no separate inline find field.** |
| Capture button | `height: 34px; padding: 0 12px; background: #1a1815; border: 1px solid #3d3729; border-radius: 8px`, label `+ Capture` (13px/600 `#f2eee5`). **No `n` keycap** — capture has no write path yet, so it renders hatched and disabled instead; a keycap for a key no handler handles is an invented value, and the hatching already marks the surface as unbuilt. Add the keycap once `n` actually opens capture. |
| Live counters | Pill `height: 34px; padding: 0 14px; border: 1px solid #2b2720; border-radius: 8px; background: #1a1815`, flex `gap: 14px`. Two entries only: `3 working` (mono 11px `#8fb0ff`, 6px dot `#7aa2ff` with `box-shadow: 0 0 8px rgba(122,162,255,0.85)` and the pulse animation) and `4 for you` (mono 11px `#f5b833`, flat 6px dot). **No "blocked" counter** — it was noise. |
| Project selector | `height: 34px; padding: 0 12px; border: 1px solid #2b2720; border-radius: 8px; background: #1a1815`, mono 11px `#e6e0d4`, trailing `▾` in `#a09a8e`. Values come from `/api/meta` `scopes` as today. |

### 2. Work list (section `5a`, left pane)

**One list, no tabs, no filter chip bar, no children.** Sorted most-actionable-first (the ranking work already in flight: prerequisites ahead of what they enable, live above terminal, `plan` → `task` → `note`, priority desc, recency desc, id). Notes and stale things sink. **The root holds only plans and notes — tasks are steps of a plan and never appear at root level.** Do not render a child tree; a plan's children are represented by its progress strip and are reachable by focusing it.

Two row silhouettes, so type reads without a label:

**Plan row** — a card. `display: flex; gap: 11px; padding: 12px; border-radius: 9px`.
- Type glyph: `9px × 9px; border-radius: 2px; background: #c4bdaf; margin-top: 5px` (a square).
- Line 1: `PLAN` (mono 10px/600, `letter-spacing: 0.1em`, `#c4bdaf`) · subtype chip (mono 10px `#a09a8e`, `border: 1px solid #2b2720; border-radius: 3px; padding: 0 5px`) · right-aligned state (see below).
- Line 2: title — **Newsreader 17.5px / 500 / line-height 1.26**, `#faf7ef` (or `#f2eee5` when not attention-worthy).
- Line 3: child strip + summary + relative time. Strip = one 4px-high, `border-radius: 2px` segment per child, `gap: 3px`, segment width 18–30px depending on count: done `#4fc98a` at `opacity: 0.55`, working `#7aa2ff` (pulsing), queued `#4a443a`. Summary text mono 10.5px `#a09a8e` (e.g. `1 done · 1 working · 2 queued`). Time mono 10.5px `#a09a8e`.
- Selected: `background: #211d16` plus `box-shadow: inset 2px 0 0 <state colour>`. Focused-but-not-selected: `background: #1c1a15; border: 1px solid #2b2720`. Hover on an unselected row: `background: #1a1815`.

**Note row** — a single line. `padding: 8px 12px; border-radius: 8px`, flex `gap: 10px`: a 9px × 1.5px dash `#8a8378`, `NOTE` (mono 10.5px `letter-spacing: 0.1em` `#a09a8e`), title in **13.5px italic `#c4bdaf`**, then a right-aligned mono 10px marker (`idea`, `stale 21d`).

Row-level state markers (right of line 1, mono 10px/600 + 5px dot):
`WAITING ON YOU` `#f5b833` · `CLAUDE WORKING` `#8fb0ff` (pulsing dot) · `QUEUED` `#a09a8e` (dot `#6f6a5f`) · `SNAGGED · OUTSIDE BLOCKER` `#f4665c` · `READY TO PICK` `#4fc98a`.

### 3. Detail pane (section `5a`, main column)

Order top to bottom: **header block → graph → goals → body → (rail: properties, thread, related)**. Body sits *below* goals deliberately: the goals are what you review against, the body is supporting prose.

**Header block** — `padding: 20px 26px 18px; border-bottom: 1px solid #211e17`.
- Meta row (`gap: 9px`, `margin-bottom: 10px`): type square (9px) + `PLAN` (mono 10px/600 `letter-spacing: 0.12em` `#c4bdaf`) + subtype chip (`height: 20px; padding: 0 7px; border: 1px solid #2b2720; border-radius: 4px`, mono 10px `#a09a8e`) + state pill (`height: 20px; padding: 0 8px; border-radius: 4px`, mono 10px/600 `letter-spacing: 0.06em`, tinted per state, e.g. working: `background: rgba(122,162,255,0.1); border: 1px solid rgba(122,162,255,0.4); color: #8fb0ff`, containing a pulsing 5px dot) → then spacer → full id (mono 11px `#a09a8e`) + **copy button** (`height: 19px; width: 21px; border: 1px solid #2b2720; border-radius: 4px; background: #1a1815`, glyph `⧉`, hover `color: #f2eee5; border-color: #5c5344`) + `Edit` button + `⋯` overflow.
- Title: **Newsreader 30px / 500 / line-height 1.14 / `letter-spacing: -0.015em`**, `max-width: 26ch`, `#f2eee5`.

**Goals** — section label `GOALS · 1 OF 2 APPROVED` (mono 10px, `letter-spacing: 0.14em`, `#a09a8e`) with a `1px #211e17` rule filling the row. Each goal is `padding-left: 16px; box-shadow: inset 2px 0 0 <goal colour>`:
- State line: state word (mono 10px/600 `letter-spacing: 0.12em`; declared `#c4bdaf`, approved `#3fc5c5`, achieved `#4fc98a`) + stamp meta (mono 10px `#a09a8e`, `md · 22m ago` or `never reviewed`) + right-aligned `⋯` button (20×22px, `border: 1px solid #2b2720; border-radius: 4px`).
- Outcome: **Newsreader 18px / line-height 1.45**, `#faf7ef`. This is the headline — never a label.
- Then a `grid-template-columns: 64px minmax(0, 1fr); gap: 7px 14px` block: label `VERIFY` (mono 10px `letter-spacing: 0.1em` `#a09a8e`) → verification prose (14px / 1.6 `#c4bdaf`); label `NOTE` → stamp description (13.5px / 1.6 italic `#a09a8e`) when present.
- **No inline approve/reject/reset buttons.** Those live in the `⋯` menu (section `3c`).

**Body** — label `BODY` + rule + a small `edit` button. Rendered markdown, `max-width: 64ch`: paragraphs 14.5px / 1.65 `#ded7c9`; `ul` `padding-left: 20px`, items 14px / 1.6; inline code mono 0.88em on `background: #1f1c16; border-radius: 3px; padding: 1px 5px; color: #f0e6d2`; blockquote `padding-left: 12px; border-left: 2px solid #332d24`, italic `#a09a8e`. Keep the existing `Markdown.tsx` (micromark) — only restyle.

**Right rail** (`280px`), three blocks, each headed by a mono 10px `letter-spacing: 0.14em` `#a09a8e` label:
- `PROPERTIES` — rows `padding: 5px 0; border-bottom: 1px solid #1e1b15`, label mono 10.5px `#a09a8e`, value right-aligned: **id** (truncated + `⧉` copy + `link` copy), **priority** stepper (`− +` in a `border: 1px solid #2b2720; border-radius: 5px` group, value mono 10.5px, `#f5b833` when positive), **status** select (`padding: 2px 8px; border: 1px solid #2b2720; border-radius: 5px`, 12px `#e6e0d4`, `▾` `#a09a8e`), **tags** (pills `padding: 1px 8px; border-radius: 999px; border: 1px solid #2b2720`, 11.5px `#e6e0d4`, plus a dashed `+` button), **created**, **updated** (mono 10.5px `#c4bdaf`).
- `THREAD · n` — per comment: 18px circle avatar (initials, mono 10px, tinted background at 16% alpha), author 12px/600 `#e6e0d4`, relative time mono 10.5px `#a09a8e`, then body 12.5px / 1.55 `#c4bdaf`. A lifecycle comment adds a transition badge (mono 9px, `OPEN → CLAIMED`, `border: 1px solid rgba(79,201,138,0.4)`, `color: #4fc98a`). Composer at the bottom: `padding: 7px 10px; border: 1px solid #2b2720; border-radius: 7px; background: #1a1815`, placeholder 12.5px `#a09a8e`. **No `c` keycap** — the composer has no write path yet, so it renders hatched and inert instead; a keycap for a key that does nothing is an invented value, and the hatching already marks the surface as unbuilt. Add the keycap once `c` actually opens it.
- `RELATED` — same-tag / mentioned-in items, `padding: 7px 9px; border-radius: 7px; background: #1a1815`, kind label mono 10px `#a09a8e`, title 12.5px / 1.35 `#c4bdaf`. **This is adjacency, not graph edges** — dependencies belong in the graph, and inherited context is gone entirely (the parent is one click away).

**Removed from today's UI, on purpose:** the filter chip bar (status/subtype/tag chips), the `done/canceled` toggle, the inline find field, the "Inherited context" section, and the tree's `N visible` counter.

### 4. Focused graph (sections `7a`, `7b`, `8a`)

The centrepiece. It answers one question: *what is this thing waiting on, what is it made of, and what does finishing it release?*

**Model — three edges, always the same three, whatever is focused:**
1. **Containment** — a bordered box holds the focused thing's children, laid out in dependency order.
2. **Upstream** (`depends on`) — one level, outside the box on the left.
3. **Downstream** (`unblocks`) — one level, outside the box on the right.
Plus the **parent**, as a chip on its own line above the graph (an edge, not a container).

When a **task** is focused, the box becomes its containing plan (label `IN PLAN · <title> ↗`, clickable), siblings render dimmed (`opacity: 0.72`), and the focused task carries `box-shadow: 0 0 0 2px rgba(122,162,255,0.16)`. When a **note** is focused there is no lane at all — just its home box (`ATTACHED TO · <title> ↗`).

**Geometry — one constant, everything derived from it:**
```
node:            width 118–130px (in-pane), 174–190px (expanded); height 88px; border-box
                 padding 9px 10px; border-radius 8px; border 1px
title:           height = 88 - 18 (padding) - 2 (border) - extras; overflow hidden
                 extras: child strip 10px, meta line 17px
                 → 68px plain (4 lines at 12.5/1.3) · 58px with a strip (3 lines)
                 → 51px with a meta line (3 lines) · 41px with both
                 derive it — do not hard-code per node, or titles clip
                 overflow-wrap: anywhere, so identifiers like THINGS_PROJECT wrap
                 rather than being sliced mid-glyph
stack gap:       8px
pitch:           88 + 8 = 96
centre(n):       44 + n * 96                       // 44, 140, 236, …
column height:   n * 88 + (n - 1) * 8              // 88, 184, 280, …
centred short column in a taller track: add (track - content) / 2 first
                 → a 2-node column in a 280px track centres at 92 / 188
connector column: width 26px, height = tallest column
  stub:           left 0 or 13px, width 13px, height 1px, background #3d3729
  trunk:          left 13px, width 1px, from min(centre) to max(centre)
  live edge:      background linear-gradient(90deg, rgba(122,162,255,0.7), #3d3729)
```
Every stub sits at a `centre(n)`. **Do not hand-place these** — derive them, or the lines miss the nodes (this bit me three times; the specimen sheet in `8a` prints the formula at the top).

Fan-out (1 → n), fan-in (n → 1), chains, diamonds (1 → 2 → 1) and independent siblings are all the same primitive: a connector column whose stubs are the source centres on one side and the target centres on the other.

**Node anatomy:**
- **Border tinted by state** (full border, not just an accent).
- **Corner chip** overhanging at `top: -7px; right: -7px`, `16px × 16px`, `border-radius: 50%` (or `4px` for a plan), `background:` the *pane behind it* (`#131210` outside the box, `#181613` inside — this is what makes it read as a break in the border rather than a sticker), `border: 1px solid <state colour>`, glyph at 9px in the same colour. **The node itself must not have `overflow: hidden`** or it slices the chip — clip the title instead.
- **Glyphs:** `✓` done · `◐` reviewable · `!` blocked from outside the plan · `✕` canceled · `·` (dashed ring) = this node is a note · `▪` in a squared chip = this node is a plan · pulsing dot = an agent holds a claim. **Queued gets no chip at all.** Hovering a chip names the state in the model's own word, so the vocabulary is readable without this list. Implemented in `web/src/graph/model.ts`.

  Two errors in the original of this list, both resolved against screen F (`screens.dc.html`, `id="8a"`) while the graph was built. First, it claimed the glyphs reuse the CLI vocabulary from `internal/tui/detail.go` — they do not. There `◐` and `✓` are a *goal's* review states, not a thing's state, and a thing's state has no glyph vocabulary in the TUI. Second, it read `·` as stale. Screen F draws `·` in a dashed ring as the **note** glyph and carries a note's age on its meta line instead (`note · idea · 21d`); no specimen anywhere draws a stale chip. Staleness shows where the work list already shows it, on the note row's meta line.
- **Child strip** on any node with children: up to 5 segments (`6px × 4px`, `gap: 2px`, `border-radius: 1px`; filled `rgba(79,201,138,0.6)`, empty `#4a443a`) + count (mono 9.5px `#a09a8e`). Over 5 children, segments fill proportionally and the count carries the exact truth. Keep the whole row inside the node's content box.
- **Second meta line** (optional, mono 9.5px): `claude · 4m` for a claim (`#8fb0ff`), `blocker outside the plan` (`#f4665c`), `note · idea · 21d` (`#8a8378`).

**Chrome:** no `DEPENDS ON` / `UNBLOCKS` axis labels — position carries direction, with a faint `›` (`#5c5344`, 12px, in a 20px column) on the edges crossing the box boundary. The box is labelled `THIS PLAN · 4 TASKS · 1 DONE` (mono 10px, `letter-spacing: 0.1em`, `#c4bdaf`) as an **in-flow first child**, never `position: absolute` with a negative offset (that gets clipped by the scroll container).

**Long titles** — decided: four-line nodes in the pane. A fifth line clips, which reads as "there's more, open it". Two alternatives are drawn in `6c` with their trade-offs: one-line + hover peek (densest, but a screenshot loses the titles), and numbered nodes with a key below (best past ~8 tasks — consider switching to it automatically).

**Density:** the in-pane lane has a ~700px budget (1500 − 460 list − 280 rail − padding). At that width: flanking nodes 104–112px, in-box nodes 118–130px. `⤢ expand` (button, `height: 22px; padding: 0 9px`) gives the wide treatment in `7b`: 174–190px nodes, downstream fanning to several. Lane is `overflow-x: auto` — never let a terminal node hang half-clipped at the pane edge.

### 5. Quick capture (section `4b`)

Triggered by `n` or the header button. Centred card, `width: 640px`-ish, `background: #1a1815; border: 1px solid #3d3729; border-radius: 12px; box-shadow: 0 24px 60px rgba(0,0,0,0.6)`.
- Title field: Newsreader 19px / 1.3 `#faf7ef`; placeholder-as-value in the mock.
- Body field: 13.5px / 1.6 `#6f6a5f` placeholder "Body — markdown, optional…".
- Footer bar (`padding: 10px 16px; border-top: 1px solid #272319; background: #181613`, flex `gap: 6px`): type toggle — three pills, each with its type glyph (dash / ring / square) and label, selected pill `background: #211d16; border: 1px solid #3d3729; color: #e6e0d4`, unselected `border: 1px solid #2b2720; color: #6f6a5f`; **`note` is the default**. Then a dashed `+ tag` pill, an optional `under: <plan> ▾` parent pill, then right-aligned `File it ⏎` primary button (`height: 28px; padding: 0 13px; background: #f5b833; color: #131210; font-weight: 600; border-radius: 7px`).

Maps to the existing capture path (a `note` under an optional parent). `⏎` files and closes; `Esc` cancels.

### 6. Goal action menu (section `3c`)

A `⋯` on each goal opens a 236px menu (`background: #1a1815; border: 1px solid #332d24; border-radius: 9px; box-shadow: 0 16px 40px rgba(0,0,0,0.55); padding: 5px`). Items `padding: 7px 9px; border-radius: 6px`, 13px, each with a 6px state dot; hover `background: #211d16`:
`Approve` (`#3fc5c5`) · `Mark achieved` (`#4fc98a`) · `Reject with a note…` (`#f4665c`) · divider (`1px #272319`) · `Reset to declared` · `Edit outcome & verification`.

These are **one-off actions, not a review flow** — the maintainer reviews goals conversationally with agents; the UI just needs the individual verbs reachable. `Reject` requires a note.

## Interactions & behaviour

- **Poll loop unchanged:** `/api/version` every 500ms, reload the forest when the watermark advances; 30s redraw tick for relative times. Selection, scroll and collapse state must survive a reload (they already do — keep the URL as the source of truth).
- **URL grammar unchanged:** scope and focused thing in the path, lenses in query params (`web/src/route.ts`). The filter chip UI is gone but the lens params should keep working so existing links don't break.
- **Keyboard:** keep `j`/`k`/`ArrowDown`/`ArrowUp` (move), `h`/`l` (ascend/expand where still meaningful), `?` (help), `⌘K`/`Ctrl-K` (palette). Add `n` (capture) and `c` (comment). `/` should open the palette rather than focusing an inline field.
- **Pulse animation:** `@keyframes` `0%,100% { opacity: 1 } 50% { opacity: 0.35 }`, `1.9s ease-in-out infinite`, on live dots only. Respect `prefers-reduced-motion` — drop to a static dot.
- **Hover states:** node/row `border-color: #5c5344` or `background: #1a1815`; buttons brighten text to `#f2eee5` and border to `#5c5344` (`#d99038` for the graph-expand affordance).
- **Graph clicks:** any node navigates (existing `onNavigate` → canonical `/thing/<id>` resolve). The box label navigates to the containing plan. Keep the "focus the stable detail pane before navigating" trick in `App.tsx` so keyboard focus isn't lost.
- **Copy buttons:** `⧉` copies the raw id; the `link` button copies `location.origin + /thing/<id>`. Confirm with a brief inline label change (the existing `HeaderMeta` behaviour, ~1.2s, `aria-live="polite"`).
- **Editing:** inline and optimistic, reconciled by the next poll — the pattern `StatusControl` already uses. Priority stepper writes immediately. Tag add/remove writes immediately. Title/body use an explicit `Edit` affordance with save/cancel, because a mis-keyed title on a plan is expensive.
- **Empty states:** an empty plan still draws its containment box with a dashed `nothing filed yet` placeholder (`8a`, section 5). A thing with no edges at all draws as a single node.

## State management

Reuse what exists (`App.tsx` signals): route-derived `scope` / `selID`, `forest` + `forestScope` guard, `loaded`, `error`, `dataVersion`, redraw `clock`, `showPalette`. Remove `collapsed` (no tree), `findText`, and the lens chip state if the chip bar goes.

New state:
- `graphExpanded: boolean` — per-view, not persisted.
- `capture: { open, title, body, type, tags, parentId }` — modal-local.
- `goalMenu: { goalId | null }` — which `⋯` menu is open.
- `editing: { field: 'title' | 'body' | null, draft }`.

## Colour semantics — read this before touching `tokens.css`

The redesign **re-maps state colour to one meaning per hue**. Rationale is drawn in section `5b`:

| Meaning | Colour | Why |
|---|---|---|
| Only you can move it (reviewable, goals to walk) | `#f5b833` amber | The single "come here" colour. Should be rare. |
| An agent holds a claim, now | `#7aa2ff` blue, pulsing | Matches the existing `--claimed` (`#5f87ff`) semantic. Motion carries as much as hue. |
| Pickable, nobody on it | `#4fc98a` green | Dimmed green = done, so green always means "no obstacle". |
| Queued behind its own siblings | neutral `#6f6a5f` / `#a09a8e` | **This is most of the graph and it is working as designed — it gets no colour.** |
| A real snag (blocker outside the plan, rejected goal, voided verification) | `#f4665c` red | Never routine. |
| Goal review state | `#3fc5c5` cyan | Its own axis, as `tokens.css` already separates `--goal-*` from `--status-*`. |
| Type (plan / task / note) | no hue — shape only | Frees amber for attention. |

**The deliberate divergence:** today `--status-blocked: #ff5f5f` paints roughly a third of the rows red. Red on a third of the screen trains you to ignore red, so a genuine snag looks like everything else. This design makes blocked neutral. **That splits the web view from the TUI (`internal/tui/styles.go`) unless both are retuned** — tokens.css says outright that the two surfaces share one vocabulary. Decide before implementing: retune both, or keep the TUI as-is and accept the drift. Do not half-apply it.

## Design tokens

Add/replace in `web/src/styles/tokens.css`. Names follow the existing convention.

```css
/* Surfaces — warm dark */
--bg:            #131210;  /* pane */
--bg-panel:      #1a1815;  /* nodes, inputs, pills */
--bg-panel-2:    #181613;  /* containment box */
--bg-header:     #161410;  /* header, list pane, rail */
--bg-selected:   #211d16;
--bg-hover:      #1f1c16;
--border:        #2b2720;
--border-strong: #3d3729;
--border-hover:  #5c5344;
--rule:          #211e17;
--rule-faint:    #1e1b15;
--node-border:   #332d24;
--segment-empty: #4a443a;

/* Text */
--fg:            #f2eee5;
--fg-bright:     #faf7ef;
--fg-body:       #ded7c9;
--fg-soft:       #e6e0d4;
--fg-muted:      #c4bdaf;
--fg-dim:        #a09a8e;   /* AA at 10px on --bg-header (~6.5:1) */
--fg-faint:      #8a8378;
--fg-chrome:     #7d776b;   /* keycaps, separators ONLY — fails AA for text */

/* State — one meaning each */
--state-working:  #7aa2ff;   --state-working-text: #8fb0ff;
--state-ready:    #4fc98a;
--state-attention:#f5b833;
--state-snag:     #f4665c;
--state-queued:   #6f6a5f;

/* Goal review axis */
--goal-declared: var(--fg-muted);
--goal-approved: #3fc5c5;
--goal-achieved: #4fc98a;

/* Type accent (shape carries type; this is only for the glyph) */
--type-mark:     #c4bdaf;

/* Tints */
--tint-working: rgba(122,162,255,0.09);  --tint-working-border: rgba(122,162,255,0.55);
--tint-ready:   rgba(79,201,138,0.05);   --tint-ready-border:   rgba(79,201,138,0.42);
--tint-attn:    rgba(245,184,51,0.06);   --tint-attn-border:    rgba(245,184,51,0.50);
--tint-snag:    rgba(244,102,92,0.06);   --tint-snag-border:    rgba(244,102,92,0.45);
--tint-plan:    rgba(196,189,175,0.04);  --tint-plan-border:    rgba(196,189,175,0.42);

/* Spacing — unchanged scale */
--sp-1: 4px; --sp-2: 8px; --sp-3: 12px; --sp-4: 16px; --sp-5: 24px;

/* Radius */
--r-sm: 4px; --r-md: 6px; --r-lg: 8px; --r-xl: 10px; --r-2xl: 12px; --r-pill: 999px;

/* Type */
--font-serif: "Newsreader", Georgia, serif;         /* titles, goal outcomes */
--font-ui:    "Public Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
--font-mono:  "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
```

**Type scale:** detail title serif 30/1.14/−0.015em · list plan title serif 17.5/1.26 · goal outcome serif 18/1.45 · body 14.5/1.65 · verification 14/1.6 · list note title 13.5 italic · node title 12.5/1.3 · rail values + comments 12.5/1.55 · labels mono 10–10.5 with 0.1–0.16em tracking · node meta + counts mono 9.5.

**Accessibility floor:** `#a09a8e` is the dimmest colour allowed for *text* (≈6.5:1 on `#161410`). Never set 9–10px text in `#6f6a5f`/`#7d776b` — that failed AA at ~3.2:1 in an earlier pass. Reserve those for keycaps, dots and rules.

## Assets

**None.** No images, no icon font, no SVG. Everything is a text glyph (`✓ ◐ ! ✕ · ▪ › ↗ ⧉ ⌕ ⤢ ▾ −  +`) or a CSS box. Fonts are Google Fonts — Newsreader, Public Sans, JetBrains Mono; self-host them so `things web` keeps working offline (the binary embeds `web/dist` via `web/embed.go`).

## API gaps

The design needs data the current endpoints may not return. Check before building the UI:
1. **Child rollup per row** — done/total/working counts for the list strip and node strips (the web app derives some of this in `forest.ts` today; a node inside the graph needs it for a *nested plan*'s whole subtree).
2. **Claim holder + elapsed** — `claimed` is a boolean today; the design shows `claude · 4m`, so it needs the session/actor and claim start time.
3. **Dependency ordering** — the lane needs prerequisite edges between siblings, plus enough information to lay out fan-out/fan-in (which sibling unblocks which). `edges.outgoing`/`incoming` carry the relations; confirm the ordering the ranking work produces is exposed.
4. **Snag classification** — distinguishing "queued behind a sibling" from "blocked by something outside the plan" drives the neutral-vs-red decision. `frontier_reasons` has the reason types; make sure the outside-the-plan case is identifiable client-side.
5. **Related items** — same-tag / mentioned-in for the rail. May not exist; the rail block can ship empty or be deferred.
6. **Write endpoints** — priority, tags, title, body, comment create, goal stamp (approve/reject/reset/achieve). Only status writes exist in the web app today (`StatusControl`).

## Files

- `Things Dashboard — final.dc.html` — **the design reference. Open this in a browser.** Six sections, A–F, each captioned with its intent. Nothing in it is superseded.
- The full exploration (eight turns, including the three rejected visual directions and the colour rationale in section `5b`) stays in the design project rather than this bundle — ask for it if you want the reasoning behind a decision.
- Target files in the repo: `web/src/App.tsx`, `web/src/components/Tree.tsx` → becomes the list, `web/src/components/Detail.tsx` → splits into header/goals/body/rail, new `Graph.tsx` + `Graph.module.css`, new `Capture.tsx`, `web/src/components/CommandPalette.tsx` (absorbs the header search), `web/src/styles/tokens.css`, `web/src/forest.ts` (rollups + ordering), `web/src/api.ts` (writes).
- `web/src/components/ChipGroup.tsx` and its CSS become unused if the chip bar is dropped — delete rather than orphan.
