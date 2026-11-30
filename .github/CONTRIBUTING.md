# Contributing to Spndr

Thanks for helping. Bug reports, ideas and pull requests are welcome.

## Reporting a bug

Open an issue and say which version you have (`spndr --version`), your system, and the steps that cause
it. `~/.spndr/daemon.log` is the process log. Remove API keys and `spndr_` tokens before you paste it.

Found a security problem? Please don't open a public issue. See the [security policy](SECURITY.md).

## Working on the code

Needs Node 22 or newer and pnpm 10.

```bash
pnpm install
pnpm build
pnpm test
bash examples/quickstart.sh
```

`pnpm test` runs the full Vitest suite. That is the command CI uses. `pnpm -r test` runs each workspace package's `test` script, including `@spndr/scripts` for `scripts/*.test.ts`, and covers the same files.

Before you open a pull request:

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

CI runs those as separate jobs, plus a daemon health check, a spend-cap check, and a usage-log check.

## Pull requests

- Keep each pull request to one change, and explain what it changes and why.
- Add or update tests for new behaviour.
- Match the style of the code around your change.
- Write commit messages as `type: what changed`, for example `fix: reject a second in-flight request over the daily cap`.
  Types are `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf` and `ci`.

## Licence

Spndr is licensed under the [GNU General Public License v3.0 or later](../LICENSE). By sending a pull
request, you agree that your contribution is released under the same licence.

Everyone taking part is expected to follow the [code of conduct](CODE_OF_CONDUCT.md).
