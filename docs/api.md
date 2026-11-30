# Local API

The daemon serves a versioned control API on `127.0.0.1` only. The `spndr` CLI uses it for keys, apps, caps, the log, and usage. Start the daemon first (`spndr start`). A non-loopback `Host` header is rejected.

Every `/api/v1` route needs one of these credentials. A request with neither is rejected, including `curl` with no `Origin` or `Sec-Fetch-Site` header.

- **Admin token.** The first time the daemon starts it writes a random token to `~/.spndr/admin-token` (mode `0600`) and reuses that file on later starts. The CLI reads it and sends `Authorization: Bearer …`. The token does not start with `spndr_`. Comparison is constant time.
- **Dashboard session.** A paired browser sends the `spndr_session` cookie (`HttpOnly`, `SameSite=Strict`, `Path=/api`) and the `x-csrf-token` header. `GET /session` may omit the CSRF header so the page can learn the token after a reload. `GET /events` may omit it because `EventSource` cannot set headers. The cookie is still required. Other reads and every write need both.

An app token (`spndr_…`) is only for the proxy (`/openai`, `/anthropic`, `/openrouter`, `/ollama`). It never authorizes `/api/v1`. If a request presents an `Authorization` header, that header has to be the admin token. A wrong bearer is not ignored in favor of a cookie.

If the request includes an `Origin` header, it has to be this daemon's own loopback origin: `http://127.0.0.1:<port>`, `http://localhost:<port>`, or `http://[::1]:<port>`. `Sec-Fetch-Site: cross-site` is rejected. That check sits beside the `Host` check.

`POST /api/v1/session/pair` is the one route that does not use those credentials. It takes a pairing code. The code lasts 10 minutes, works once, and the comparison is case-insensitive. A wrong code backs off (1s, then 2s, 4s, and so on, capped at 60s). After 5 failures the code is discarded. `spndr pair` prints a new one. `spndr sessions revoke` deletes every dashboard session. The server also drops a session 30 days after it was issued, even if the browser still has the cookie.

`GET /api/v1/events` is a server-sent event stream. Each event is metadata: an app was added, a cap changed, a key was stored or removed, a request was proxied, or a cap rejected one. Events do not include prompts, completions, or key material.

| Method | Path                          | Purpose                                                                  |
| ------ | ----------------------------- | ------------------------------------------------------------------------ |
| GET    | `/api/v1/health`              | Same facts as `/health`, plus `apiVersion`                               |
| GET    | `/api/v1/status`              | Health plus the bound port                                               |
| GET    | `/api/v1/pricing`             | Version and date of the price table                                      |
| GET    | `/api/v1/events`              | SSE stream                                                               |
| GET    | `/api/v1/keys`                | Whether each provider key is set, and its last four characters           |
| POST   | `/api/v1/keys/:provider`      | Body `{ "key": "..." }`. The key is not returned                         |
| DELETE | `/api/v1/keys/:provider`      | Remove a provider key                                                    |
| GET    | `/api/v1/apps`                | Apps, hints, and caps                                                    |
| POST   | `/api/v1/apps`                | Body `{ "name" }`. The `spndr_` token is returned once                   |
| DELETE | `/api/v1/apps/:name`          | Revoke a token. Usage history stays                                      |
| GET    | `/api/v1/apps/:name/caps`     | Daily and monthly caps in USD, or null                                   |
| PUT    | `/api/v1/apps/:name/caps`     | Set with a number, clear with null                                       |
| GET    | `/api/v1/log`                 | Usage rows. Query: `tail`, `app`, `provider`, `status`, `since`, `until` |
| GET    | `/api/v1/usage`               | Totals. Query `by` is `app`, `provider`, `model`, or `day`               |
| PUT    | `/api/v1/apps/:name/approval` | `{ "aboveUsd": 0.5, "timeoutSeconds": 120 }`. Null clears the rule       |
| GET    | `/api/v1/approvals`           | Held requests. `?status=pending` filters. Metadata only                  |
| POST   | `/api/v1/approvals/:id`       | `{ "decision": "allow" }` or `"deny"`                                    |

A request whose estimate is above the app's threshold waits in memory. The body is not written to sqlite. `spndr approve --watch` prints new holds. `spndr approve <id> allow` or `deny` resolves one. If nobody answers before the timeout, Spndr denies the request.

Prices are the versioned file shipped with Spndr, or `~/.spndr/pricing.json` when that file exists. A completed request is settled from the provider's usage block: token counts, Anthropic cache tokens (cache writes at 1.25× input, cache reads at 0.1×), or OpenRouter's `usage.cost` when that field is present. The estimate is only a hold so the cap can be checked before the call. A model missing from the table is priced at the most expensive listed rate for that provider, and the proxy holds it for approval when the app has an approval rule. Paths outside the priced set (see [proxy.md](proxy.md)) are refused with **403** `endpoint_not_priceable`, or held the same way.

## Login service

```bash
spndr service install
spndr service uninstall
```

On macOS this writes `~/Library/LaunchAgents/com.ghostbytestudios.spndr.plist` and bootstraps it with `launchctl`. `KeepAlive` is `{ SuccessfulExit: false }`, so a clean stop is not started again. On Linux it writes `~/.config/systemd/user/spndr.service` and runs `systemctl --user enable --now`. `Restart=on-failure` does not relaunch the unit after `systemctl --user stop` or a zero exit. The unit runs `spndr start --foreground` with `SPNDR_HOME` set. Windows is not supported. `spndr stop` uses `launchctl bootout` or `systemctl --user stop` when that unit is installed.
