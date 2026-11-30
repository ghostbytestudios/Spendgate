# Privacy

Spndr runs on your machine. It is a proxy, not an account.

## What stays local

| Data              | Where it lives                                                   |
| ----------------- | ---------------------------------------------------------------- |
| Provider API keys | OS keychain, service `spndr`, one entry per provider             |
| App tokens        | SHA-256 hash and a 4-character hint in sqlite                    |
| Usage             | sqlite: app, provider, model, tokens, cost, status, time         |
| Daemon state      | `~/.spndr/daemon.json` (pid, port, and a nonce `/health` echoes) |
| Admin token       | `~/.spndr/admin-token`, mode `0600`. The CLI sends it            |
| Dashboard session | A hash and an expiry in `~/.spndr/sessions.json`                 |
| Process log       | `~/.spndr/daemon.log` (route, status, cost, request id)          |

The home directory is created mode `0700`. The database, config, and log are mode `0600`.

## What is not stored

Prompts, completions, tool arguments, images, and embeddings are not written to sqlite or the daemon
log. They are held in memory only for as long as it takes to forward the bytes and read a usage block.
A streaming response is scanned for token counts and is not kept.

Over-cap rejections are logged as metadata (`status=rejected`, HTTP 402) so you can see that a cap
fired. The body is not logged.

## What leaves the machine

The forwarded request goes to the provider you configured (or to Ollama on `127.0.0.1`). Spndr does
not add analytics, and it does not phone home. The dashboard session cookie, `Origin`, `Referer`, and
`Sec-Fetch-*` are removed first. The app token is replaced with that provider's key and is not sent
upstream.

`SPNDR_UPSTREAM_OPENAI`, `SPNDR_UPSTREAM_ANTHROPIC`, `SPNDR_UPSTREAM_OPENROUTER`, and
`SPNDR_UPSTREAM_OLLAMA` replace that provider's base URL. The daemon logs a warning when one is set,
because the provider key is sent there. They exist so tests can use a local stub.

## Test keystore

`SPNDR_KEYSTORE=memory` writes `~/.spndr/keystore.json` in plaintext. Production leaves the variable
unset and uses the OS keychain. A keychain error is fatal. Spndr will not copy the key into a file
to "keep working".

## Network

The listen address is `127.0.0.1`. A connection from another address is dropped. A request whose
`Host` header is not `127.0.0.1` or `localhost` is rejected with 403, which blocks a browser page on
another site from calling the proxy through DNS rebinding. `/api/v1` also requires the admin token
or a paired dashboard session, and it rejects an `Origin` that is not this daemon's own host and port.
