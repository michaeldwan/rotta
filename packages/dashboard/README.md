# @things/dashboard

The things dashboard on [Effect UI](https://github.com/Effect-TS/ui). `things
serve`, the compiled executable and the Worker all serve its build.

## Layout

- `src/App.ts`: the root, the shell. It holds the route, what is open over
  the page (`Overlay`), the theme, the narrow layout and the clock, and
  shares them through `ShellProvider`. It lays out the sidebar, the list
  pane, the thing page, the overlays and the graph, and refreshes the
  project's reads when the server reports a new data version or the soonest
  claim the list shows expires.
- `src/routes.ts`: the URLs. `/` is All projects; everything else is a
  project's page, `/<project>/-/<id>?view=<view>`, where the project name may
  hold slashes and `<id>` may be an imported thing's old id, which App
  resolves and replaces.
- `src/shell/`: the shell's parts and its contract with the areas.
  `Shell.ts` (the shared key, `ShellValue`, `Overlay`, `ShellAction`),
  `keys.ts` and `keymap.ts` (the one key handler and every declared key),
  `Sidebar.ts`, `TabBar.ts`, `ProjectSwitcher.ts`, `ProjectsPage.ts`,
  `footer.ts`.
- `src/list/`, `src/page/`, `src/overlays/`, `src/graph/`: one area each,
  with a README saying what it owns, its entry point, and how it reads data,
  asks the shell and declares keys. Each keeps its own CSS file.
- `src/domain/`: Schemas and pure functions every area uses: the API's
  shapes (`Api.ts`), a thing's state, cue, reasons and progress
  (`Thing.ts`), times, actors, views, locations, the theme and the change
  feed.
- `src/components/`: view functions every area uses: status glyphs and
  icons, badges, labels, reasons, avatars.
- `src/queries/`: the read API's queries, decoded with the core's Schemas,
  and `SendWrite`, the one Command that sends a write to the write API.
  `src/domain/Write.ts` says what a write is, what came back, how the toast
  says it and which write undoes it. App shows the one toast (the kit's
  ToastProvider) and runs its Undo.
- `src/styles.css`: tokens for both themes, the base, the shell's layout and
  the shared classes. Geist and Geist Mono are served from
  `src/styles/fonts` under the SIL Open Font License (`geist-OFL.txt`),
  from the `geist` npm package 1.9.2.

## Commands

- `mise run web-build` builds it into `dist/assets.js`, the
  `@things/dashboard/assets` module: each built file's bytes by its path.
  `things serve` from source serves the build it finds when it starts
  (`packages/cli/src/dashboardAssets.ts`), `mise run compile` compiles it
  into the executable, and the Worker's build makes its own
  (`packages/worker/scripts/buildHost.ts`).
- `mise run web-dev` runs Vite on port 5173 in front of this worktree's
  server on the dev store (port 7719, or `THINGS_WEB_PORT`). Effect UI's
  DevTools plugin redraws a component edit in place, or reloads and restores
  each instance's Model and query results, and adds its inspector overlay.
- `mise run web-live` runs the same Vite on port 5174 in front of the
  installed server already serving the live store. Its writes are real.
- `mise run web-test` runs the Stories, Scenes and Plays (`*.test.ts` beside
  the components), on vitest with `@effect/vitest`, in Node with no DOM.
- In dev, the sidebar's footer shows a pill saying whether the server's
  store is real data or the dev store, from `api/meta`.

`node_modules/@effect/ui/AGENTS.md` is Effect UI's guide (`LLMS.md` upstream),
matching the installed snapshot. Read it before writing components.

## The Effect UI snapshot

`@effect/ui`, `@effect/ui-kit` and `@effect/ui-devtools` aren't on npm. They
install from pkg.pr.new snapshots, every package at one commit of
`Effect-TS/ui`:

- Pinned: `9a74c82` (`9a74c8278e18ceea2ef0aa153d1b78fb69a8694a`, 2026-12-01),
  the last commit on `main`. `pnpm-lock.yaml` records each tarball's integrity.
- To move it, change the sha in all three URLs in `package.json` together and
  run `pnpm install`; one package alone can't resolve the others from npm.
  pnpm warns about unmet `@effect/*` peers for a URL; the upstream README says
  to ignore that.
- The snapshots need `effect` 4.1.6 or later (`@effect/ui-kit`'s peer range),
  which the workspace catalog sets for every package.
- Upstream is archived: the GitHub repository went read-only on 2026-12-01, and
  the launch page (https://ui.effect.website) says Effect UI moves into the
  Effect monorepo (https://github.com/Effect-TS/effect). Look there, and on npm
  under `@effect/ui`, for its successor before moving the sha; the archived
  repository's snapshots are the last.

## Built size

At the pinned sha, with Vite 8 and every area built: the entry chunk is
693 kB of JavaScript, 237 kB gzipped, with 33 kB of CSS, over Vite's
500 kB warning. The graph's chunk (25 kB, and 7 kB of CSS) and ELK, with its
1.6 MB worker, load only when the graph opens. The two variable fonts are
69 kB and 71 kB. The skeleton before the shell was 371 kB, 127 kB gzipped.
