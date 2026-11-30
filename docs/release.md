# Release

Nothing in this repository publishes a package, a Homebrew tap, or a GitHub release. Those steps need the owner's credentials.

## npm

`@spndr/cli`, `@spndr/core`, and `@spndr/daemon` are `"private": true`, so `npm publish` refuses them. The CLI bin is `spndr` and points at `packages/cli/dist/main.js`. It depends on the other two workspace packages, which are not on the public registry.

To publish, the owner would:

1. Create an npm token and run the publish themselves. Do not put the token in the repo.
2. Publish `@spndr/core` and `@spndr/daemon` before `@spndr/cli`, or bundle the CLI into one file first. The workspace protocol (`workspace:*`) is not valid on the public registry as-is.
3. Remove `"private": true` only on the packages they intend to ship.

This tree does not do those steps.

## Homebrew

`packaging/homebrew/spndr.rb` is a draft. It has no tarball URL and no checksum, and `brew install` stops with an explanation. Filling those in needs a tagged GitHub release, which needs the owner's permission to push a tag and publish the formula to a tap.

## GitHub Pages

`.github/workflows/pages.yml` builds the dashboard in demo mode (mock data, no daemon, no keys) on `main`. It deploys that build only when GitHub Pages is already enabled and the source is GitHub Actions. If Pages is off, the workflow says so and skips the deploy instead of failing on a 404. Turning Pages on, and choosing GitHub Actions as the source, is a repository setting only the owner can save.

The project site path is `https://ghostbytestudios.github.io/<repository>/`. The workflow sets `VITE_BASE` from the repository name, so renaming Spendgate to Spndr does not require a workflow edit.
