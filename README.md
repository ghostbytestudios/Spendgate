# Spndr

[![CI](https://github.com/ghostbytestudios/Spendgate/actions/workflows/ci.yml/badge.svg)](https://github.com/ghostbytestudios/Spendgate/actions/workflows/ci.yml)
[![License: GPL v3](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

Spndr is a local-first API key and spend-cap proxy for AI providers.

Your apps talk to Spndr on `127.0.0.1`. Spndr checks the app's daily and monthly cap, swaps the app's
`spndr_` token for the real provider key, and forwards the request. Provider keys stay in the OS
keychain. The usage log records tokens, cost, and status. It does not record prompts or completions.

The GitHub repository is [ghostbytestudios/Spendgate](https://github.com/ghostbytestudios/Spendgate)
until it is renamed to Spndr. GitHub redirects the old URL, so these links keep working after the rename.

Phase 1 is the CLI and the local daemon. There is no Electron app, no tray icon, and no installer.
The daemon serves a local dashboard at `/ui`.

## Dashboard

Open `http://127.0.0.1:8787/ui` after `spndr start` and enter the code from `spndr pair`. These pictures
are the demo build: sample apps and sample spend. They do not show provider keys or app tokens.

<img alt="Spndr overview with month and today spend, a daily chart, cap bars, and requests waiting for approval" src="docs/screenshots/overview.png" width="880">

| Queue                                                                                                                                                                | Apps and caps                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <img alt="Approval queue with two held requests and Allow and Deny" src="docs/screenshots/queue.png" width="420"><br>Held requests. Allow and Deny stay on the card. | <img alt="Apps and caps for the demo apps, including a cleared monthly cap" src="docs/screenshots/apps.png" width="420"><br>Daily and monthly caps. A switch clears a cap. |

| Audit log                                                                                                                                                                  | Narrow window                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <img alt="Audit log of demo requests with time, tokens, cost, and status" src="docs/screenshots/log.png" width="420"><br>Tokens, cost, and status. Prompts are not stored. | <img alt="Overview on a narrow screen, with the sidebar closed behind Menu" src="docs/screenshots/overview-narrow.png" width="200"><br>On a narrow window the sidebar is a drawer. |

`pnpm screenshots` retakes these from the demo server. Playwright is downloaded for that command only.
CI does not install it.

## Privacy

- The daemon binds to **127.0.0.1 only** and rejects any other `Host` header.
- Provider keys are stored in the **OS keychain** (service name `spndr`). They are not written to disk
  and they are not logged. If the keychain cannot be opened, Spndr stops. It does not fall back to a file.
- Each app gets a **`spndr_` token**, shown once. The database stores a SHA-256 hash and a four-character hint.
- The sqlite log stores app, provider, model, token counts, cost, status, and time. **Not** request or
  response bodies.
- There is **no telemetry** and no account.
- `SPNDR_KEYSTORE=memory` and `SPNDR_UPSTREAM_*` are test hooks. Memory mode writes keys in plaintext
  under the Spndr home directory. Do not use it for real keys. See [docs/privacy.md](docs/privacy.md).

## Quickstart

Needs Node.js 22 or newer and pnpm 10. This path uses a mock provider, so you do not need a real API key.

```bash
pnpm install
pnpm build
bash examples/quickstart.sh
```

The script starts a mock OpenAI server, stores a fake key, creates an app with a $5 daily cap, starts
the daemon, sends a normal request and a streaming request, and prints `spndr log`. It also checks that
the prompt and the provider key never landed in the database or the daemon log.

### Use a real provider

```bash
pnpm install
pnpm build
node packages/cli/dist/main.js start
node packages/cli/dist/main.js keys add openai
node packages/cli/dist/main.js apps add my-app
node packages/cli/dist/main.js caps set my-app daily 5
```

`keys add` asks for the key in the terminal and does not echo it. `apps add` prints the `spndr_` token
once. Point an OpenAI-compatible client at the proxy and use that token as the API key:

```bash
OPENAI_BASE_URL=http://127.0.0.1:8787/openai/v1 \
OPENAI_API_KEY=spndr_... \
node examples/chat.mjs http://127.0.0.1:8787/openai/v1/chat/completions spndr_... once "Hello"
```

Then:

```bash
node packages/cli/dist/main.js log --tail 20
node packages/cli/dist/main.js usage --by app
```

After `pnpm build`, `pnpm spndr -- status` runs the same CLI.

| Provider   | Base URL the app should use           | Auth Spndr expects     |
| ---------- | ------------------------------------- | ---------------------- |
| OpenAI     | `http://127.0.0.1:8787/openai/v1`     | `Bearer spndr_...`     |
| Anthropic  | `http://127.0.0.1:8787/anthropic`     | `x-api-key: spndr_...` |
| OpenRouter | `http://127.0.0.1:8787/openrouter/v1` | `Bearer spndr_...`     |
| Ollama     | `http://127.0.0.1:8787/ollama`        | `Bearer spndr_...`     |

Ollama does not need a provider key. The other three do. Streaming responses (SSE, and Ollama's
native NDJSON) are passed through.
For OpenAI and OpenRouter **chat completion** streams, Spndr adds `stream_options.include_usage` so the
final event carries token counts. That field is not added to `/v1/responses`. See [docs/proxy.md](docs/proxy.md).

## CLI

Global flags work before or after the command:

| Flag           | Meaning                               |
| -------------- | ------------------------------------- |
| `--json`       | Print one JSON object on stdout       |
| `--home <dir>` | Config directory (default `~/.spndr`) |

`SPNDR_HOME` sets the same directory. Files live there: `config.json`, `spndr.sqlite`, `daemon.json`,
`daemon.log`, and `admin-token` (mode `0600`). A `pricing.json` in that directory overrides the shipped price table.

| Command                                        | What it does                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| `spndr start [--port 8787] [--foreground]`     | Start the daemon. Default is to detach.                                     |
| `spndr stop`                                   | Stop it. Safe to run when it is already stopped.                            |
| `spndr status`                                 | Pid, port, and `/health`.                                                   |
| `spndr sessions revoke`                        | End every dashboard session. Pair the browser again.                        |
| `spndr keys add <provider> [--key <key>]`      | Store a provider key in the OS keychain.                                    |
| `spndr keys list`                              | Set or not set, plus the last four characters.                              |
| `spndr keys remove <provider>`                 | Delete a provider key.                                                      |
| `spndr apps add <name>`                        | Create an app and print its token once.                                     |
| `spndr apps list`                              | Apps, token hints, and caps.                                                |
| `spndr apps remove <name>`                     | Revoke a token. Usage history stays.                                        |
| `spndr caps set <app> daily <usd>`             | Set the daily cap. `monthly` works the same way.                            |
| `spndr caps set <app> --daily 5 --monthly 40`  | Set both.                                                                   |
| `spndr caps get <app>`                         | Show the caps.                                                              |
| `spndr caps clear <app> [--daily] [--monthly]` | Clear one or both. A missing flag clears both.                              |
| `spndr log [--tail 20] [--follow]`             | Recent usage rows. `--app`, `--provider`, `--status`, `--since`, `--until`. |
| `spndr log --csv usage.csv`                    | Export rows. `--csv -` writes to stdout.                                    |
| `spndr usage [--by app]`                       | Totals by `app`, `provider`, `model`, or `day`.                             |
| `spndr usage --csv spend.csv`                  | Export the summary.                                                         |
| `spndr service install`                        | Per-user launchd (macOS) or systemd (Linux) unit.                           |
| `spndr service uninstall`                      | Remove that unit.                                                           |

`keys`, `apps`, `caps`, `log`, and `usage` talk to the daemon over `http://127.0.0.1/api/v1`. Start it
first. The CLI sends the admin token from the home directory. The API and the SSE stream are described in [docs/api.md](docs/api.md).

Dollar amounts look like `5` or `12.50`. `0` blocks every request that has a non-zero estimate. Caps
reset at UTC midnight (daily) and UTC month start (monthly). Dates accept `YYYY-MM-DD` or a full
timestamp.

Exit code `0` means the command worked. Exit code `1` means it did not. `status` exits `0` even when
the daemon is stopped; the output says `running: false`.

More detail is in [docs/cli.md](docs/cli.md).

## Caps and prices

Before a request is forwarded, Spndr estimates input tokens from the JSON text (about 4 characters
each). Output tokens come from `max_tokens`, `max_completion_tokens`, `max_output_tokens`, or Ollama's
`num_predict`. When the app has a spend cap and none of those is set, the estimate uses the model's
maximum output, then Spndr lowers it — and writes that limit onto the request — until the worst case
fits the money still left under the cap. If one output token still does not fit, the daemon returns
**402** and does not call the provider. An app with no cap assumes 1024 output tokens when the request
sets no limit. The estimate, plus any in-flight reservation, is checked against the daily cap and then
the monthly cap:

```json
{
  "error": {
    "type": "spend_cap_exceeded",
    "message": "This request would exceed the daily spend cap for my-app. ...",
    "period": "daily",
    "capUsd": 5,
    "spentUsd": 4.9,
    "estimateUsd": 0.2
  }
}
```

After the provider responds, Spndr replaces the estimate with the usage block in the body or, for a
stream, in the last events. Chat Completions usage is `usage.prompt_tokens` /
`usage.completion_tokens`. The Responses API reports `usage` on the final object, and a stream puts
that object on `response.usage` inside `response.completed`. Anthropic usage is `input_tokens` and
`output_tokens`, plus `cache_creation_input_tokens` (1.25× the input price) and
`cache_read_input_tokens` (0.1×). OpenRouter's `usage.cost`, when present, is the logged dollar
amount. If a successful response has no usage block, the estimate is what gets logged and a `~`
appears in front of the cost in `spndr log`.

Prices come from `packages/core/src/pricing.json` (version 1, dated 2026-11-30). That table includes
`o1-pro` ($150 / $600 per million), `gpt-4.5-preview` ($75 / $150), `o3-pro` ($20 / $80), and the
OpenRouter id `openai/o1-pro`. A model that is not listed is priced at the most expensive known rate
for its provider (OpenAI and OpenRouter use the o1-pro tier) and `rateFor` returns `known: false`.
When the app has an approval rule, an unknown model is held even if the estimate is under the dollar
threshold. Copy the file to `~/.spndr/pricing.json` to override it. These numbers are for enforcement,
not an invoice.

Only token endpoints are priced. Other paths (images, audio, files, batches, fine-tunes) get **403**
`endpoint_not_priceable`, or a hold when an approval rule is set. `GET` and `HEAD`, including
`/v1/models`, are forwarded and recorded at $0. The allowlist is in [docs/proxy.md](docs/proxy.md).

Two requests at once cannot both pass a cap they would share. The reservation stays in force for the
whole request, including an approval wait, and is refreshed while that request is in flight. It is
removed when the response is settled. A hold opened before UTC midnight still counts against the new
day until it is released. A reservation left by a crash is dropped the next time the daemon starts, and
a hold that stops being refreshed stops counting after 15 minutes.

## Layout

| Path              | What it is                                                          |
| ----------------- | ------------------------------------------------------------------- |
| `packages/core`   | Types, pricing, caps, keystore, sqlite. Published as `@spndr/core`. |
| `packages/daemon` | The HTTP proxy. `@spndr/daemon`.                                    |
| `packages/cli`    | The `spndr` command. `@spndr/cli`.                                  |
| `packages/web`    | The dashboard served at `/ui`. `@spndr/web`.                        |
| `examples/`       | Mock provider, a tiny client, and the offline quickstart.           |

## CI

Every push and pull request runs five checks. Each one is its own job. A failure prints a GitHub
`::error::` annotation with the command to run locally, and the **CI summary** job lists pass or fail
for each check.

| Job                         | What it proves                                                             | Local command                                                  |
| --------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Lint, format, and typecheck | Prettier, ESLint, and `tsc`                                                | `pnpm format:check && pnpm lint && pnpm typecheck`             |
| Build and unit tests        | Packages build, unit and proxy tests pass                                  | `pnpm build && pnpm test`                                      |
| Daemon smoke test           | A real process answers `/health`, quickstart works                         | `pnpm build && pnpm test:smoke && bash examples/quickstart.sh` |
| Spend-cap enforcement       | Over cap is 402, under cap is forwarded, including an in-flight hold       | `pnpm test:caps`                                               |
| Usage logging               | Rows land in sqlite with tokens and cost, and without prompt or reply text | `pnpm test:usage`                                              |

CI sets `SPNDR_KEYSTORE=memory` so it does not need an OS keychain. Provider calls in tests go to a
local stub. Nothing in CI contacts OpenAI, Anthropic, OpenRouter, or Ollama.

`pnpm check` runs the local commands above.

## Roadmap

1. **CLI and local daemon** (this tree). Pass-through proxy, keychain, app tokens, caps, usage log, CI.
2. **Background service and API.** Done in this tree: `spndr service install` / `uninstall`, versioned
   `/api/v1`, and `/api/v1/events`. The CLI uses that API.
3. **Approvals.** Done in this tree: `spndr approvals set <app> --above 0.50`, a held-request queue,
   `spndr approve --watch`, and a timeout that denies. Approval events go out on `/api/v1/events`.
4. **Local web dashboard.** Done in this tree. Open `http://127.0.0.1:8787/ui` after `spndr start`
   and enter the code from `spndr pair`. The console is a collapsible sidebar (Monitor and Configure),
   a top bar with the live connection, an app filter, and alerts, plus a Settings dialog. `/settings`
   opens that dialog. The session cookie is HttpOnly, SameSite=Strict, and scoped to `/api`. CSRF
   covers dashboard reads and writes. The event stream sends the cookie and cannot set the CSRF
   header. `spndr sessions revoke` ends those sessions. Provider keys are not shown.
5. **Release prep.** The threat model, a Homebrew formula draft, and a GitHub Pages workflow for a
   mock-data demo are in the tree. npm publish, a real Homebrew tap, and turning Pages on need the
   owner's credentials, so those steps are not done. See [docs/release.md](docs/release.md) and
   [docs/threat-model.md](docs/threat-model.md).

## Contributing

See [CONTRIBUTING](.github/CONTRIBUTING.md). Security reports go through [SECURITY](.github/SECURITY.md),
not a public issue.

## License

© 2026 Ghostbyte Studios. Spndr is free software: you can share and change it under the
[GNU General Public License v3.0 or later](LICENSE).
