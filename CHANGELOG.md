# Changelog

## 1.0.0

First release of Spndr, the local-first spend-cap proxy.

- The daemon proxies OpenAI, Anthropic, OpenRouter, and Ollama on `127.0.0.1`. App tokens (`spndr_`) replace provider keys, which stay in the OS keychain.
- Daily and monthly spend caps. A request that would pass a cap is refused. Reservations stay closed when output is unbounded, and unknown models are priced at the highest listed rate for that provider.
- Completed calls settle from provider usage. A client disconnect or timeout keeps the cost Spndr could already see. The sqlite log stores tokens, cost, app, provider, model, and status, not prompts or completions.
- Requests over an app's approval threshold wait in a queue until someone allows or denies them, or the hold times out.
- `/api/v1` accepts the local admin token or a paired dashboard session. Pairing codes, the session cookie, and CSRF protect the browser. The event stream uses the cookie.
- The `spndr` CLI manages keys, apps, caps, the log, pairing, and a login service (`spndr service install` on macOS and Linux).
- The local dashboard is the ops console: sidebar, spend and cap tables, the approval queue, the audit log, and settings. README screenshots are taken from the demo build.
- GitHub Actions runs lint, format, typecheck, unit tests, the daemon smoke test, spend-cap enforcement, and the usage log.

## 0.1.0

- Local `spndr` CLI and a daemon that proxies OpenAI, Anthropic, OpenRouter, and Ollama on `127.0.0.1`.
- Provider keys in the OS keychain. App tokens (`spndr_…`) stored as hashes.
- Daily and monthly spend caps, with 402 when an estimate would exceed a cap.
- Sqlite usage log of tokens, cost, app, provider, model, and status. No request or response content.
- GitHub Actions checks for lint, types, tests, daemon health, caps, and the usage log.
- `/api/v1` requires the local admin token or a paired dashboard session. App tokens cannot call it.
