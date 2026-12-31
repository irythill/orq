# Contributing

## Branches
- `dev` is the default branch. Open every pull request against `dev`.
- `main` holds released code. It only changes through a pull request from `dev`, merged by the maintainer.
- Both branches are protected: no direct pushes, no force pushes, and the `ci` checks must pass.

## Before opening a PR
- `npm test` passes locally (it builds with `tsc`, then runs the test suite).
  The suite hides the real agent CLIs, `gh` and `herdr` behind stubs that fail; a test that needs one puts its own fake first on `PATH`.
  Notices are logged but not delivered; a test that needs the real detached `orq notice --send` uses `withRealDelivery()`, which stops it.
- Commits and PR text are in English. The PR title is a [Conventional Commit](https://www.conventionalcommits.org/)
  (`fix(pick): …`, `feat(agent): …`): it becomes the squash commit, and the release version is derived from it.
- Add a line to `CHANGELOG.md` under `[Unreleased]` for any user-visible change.
- Comments: JSDoc on modules and important functions; inline comments only where the code is hard to follow.
- CLI text is English-only.

## CI
`ci` runs on every pull request: build, tests and an install from the packed tarball.
- A PR into `dev` runs Linux and Windows on Node 24; those two checks and `title` are required to merge.
- A PR into `main` and a dispatch run the full matrix: Linux and Windows on Node 22, 24 and 26, macOS on Node 24.
  Every job of it, plus `version`, is required to merge into `main`. The `dev → main` PR is updated on every push to
  `dev`, so a break on another OS or Node version shows there right after a merge and blocks the release until fixed.

A PR title that isn't a Conventional Commit fails `title`.

## Releases
Versions come from the commit types since the last `v*` tag (`scripts/release.mjs`): `feat` → minor, `fix`/`perf` →
patch, `type!:` or `BREAKING CHANGE:` → major (minor while on 0.x); `chore`, `test`, `docs`, `ci` alone release nothing.
- Every push to `dev` opens or updates the `dev → main` PR, listing the commits and the version they call for.
- While `dev` doesn't carry that version yet, the same workflow opens (or rewrites) a `chore(release): <v>` PR from
  `release/next` into `dev` that bumps `package.json`/`package-lock.json` and moves `[Unreleased]` to
  `## [<v>] — <date>` in the changelog (`node scripts/release.mjs bump`), and dispatches `ci` on it. The `version`
  check on the `dev → main` PR fails until that PR is merged.
- Merging into `main` tags `v<version>`, publishes to npm (trusted publishing, with provenance) and creates the GitHub
  release from the changelog section.
