# @things/dashboard

The things dashboard on [Effect UI](https://github.com/Effect-TS/ui), built
beside the Solid dashboard in `packages/web` until it replaces it. For now it
is one screen: the store's projects, read from `/_/projects`.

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

At the pinned sha, with Vite 8: one JavaScript file of 371 kB, 127 kB
gzipped, and 0.6 kB of CSS. The Solid dashboard's build is 246 kB of
JavaScript, 83 kB gzipped, with 36 kB of CSS.
