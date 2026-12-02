# @things/dashboard

The things dashboard on [Effect UI](https://github.com/Effect-TS/ui), built
beside the Solid dashboard in `packages/web` until it replaces it.

## Layout

- `src/App.ts`: the root, the shell. It holds the route, what is open over
  the page (`Overlay`), the theme, the narrow layout and the clock, and
  shares them through `ShellProvider`. It lays out the sidebar, the list
  pane, the thing page, the overlays and the graph, and refreshes the
  project's reads when the server reports a new data version.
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

- `mise run dashboard-build` builds it into `dist/assets.js`, the
  `@things/dashboard/assets` module, the same shape as `@things/web/assets`.
- `THINGS_DASHBOARD=effect` makes `things serve` from source serve this build
  in place of the Solid one. `THINGS_DASHBOARD=effect mise run compile`
  compiles it into the executable instead of the Solid one.
- `mise run dashboard-dev` runs Vite on port 5175 in front of this worktree's
  server on the dev store (port 7719, or `THINGS_WEB_PORT`), as
  `mise run web-dev` does for the Solid dashboard. Effect UI's DevTools plugin
  redraws a component edit in place, or reloads and restores each instance's
  Model and query results, and adds its inspector overlay.
- `mise run test:packages` runs the Stories, Scenes and Plays (`*.test.ts`
  beside the components) with the other packages' suites.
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

At the pinned sha, with Vite 8 and the app shell: the entry chunk is 503 kB
of JavaScript, 172 kB gzipped, with 29 kB of CSS; the graph's chunk is
loaded only when the graph opens; the two variable fonts are 69 kB and
71 kB. The skeleton before the shell was 371 kB, 127 kB gzipped. The Solid
dashboard's build is 246 kB of JavaScript, 83 kB gzipped, with 36 kB of
CSS.
