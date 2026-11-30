# Local API

The daemon serves a versioned control API on `127.0.0.1` only. The `spndr` CLI uses it for keys, apps, caps, the log, and usage. Start the daemon first (`spndr start`). Management routes do not require an app token. They are reachable only from this machine, and a non-loopback `Host` header is rejected.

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

Prices are the versioned file shipped with Spndr, or `~/.spndr/pricing.json` when that file exists. A completed request is settled from the provider's usage block. The estimate is only a hold so the cap can be checked before the call.

## Login service

```bash
spndr service install
spndr service uninstall
```

On macOS this writes `~/Library/LaunchAgents/com.ghostbytestudios.spndr.plist` and bootstraps it with `launchctl`. `KeepAlive` is `{ SuccessfulExit: false }`, so a clean stop is not started again. On Linux it writes `~/.config/systemd/user/spndr.service` and runs `systemctl --user enable --now`. `Restart=on-failure` does not relaunch the unit after `systemctl --user stop` or a zero exit. The unit runs `spndr start --foreground` with `SPNDR_HOME` set. Windows is not supported. `spndr stop` uses `launchctl bootout` or `systemctl --user stop` when that unit is installed.
