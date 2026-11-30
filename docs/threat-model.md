# Threat model

Spndr is a local proxy. The person running it is the operator. The things it protects are provider keys, spend limits, and the contents of prompts.

## Assets

| Asset                   | Where it lives                                       |
| ----------------------- | ---------------------------------------------------- |
| Provider API keys       | OS keychain, service `spndr`                         |
| App tokens              | SHA-256 in sqlite. The raw token is shown once       |
| Prompts and completions | Memory only, for the duration of the proxied request |
| Spend history           | sqlite under `~/.spndr`                              |
| Dashboard session       | HttpOnly cookie. The server stores a hash            |

## Trust boundary

The daemon listens on `127.0.0.1` only and drops other remote addresses. A request whose `Host` is not loopback is rejected. That is the network boundary.

Anything that can run code as the same user can read `~/.spndr`, talk to the daemon, and use the CLI. Spndr does not try to defend against that user. It does try to keep keys and prompt text out of logs, the database, and the browser.

## What an attacker might try

**A website, or any other local client, calling the control API.** Every `/api/v1` route except pairing requires either the dashboard session cookie plus a CSRF token on writes, or the admin token in `~/.spndr/admin-token` (mode 0600) as `Authorization: Bearer`. App `spndr_` tokens never authorize the control API. The CLI sends the admin token. A request with neither credential is rejected.

**A prompt in the log.** The sqlite schema has no column for request or response bodies. The daemon log records provider, app, status, and cost. Tests grep the database and the log for a known prompt and fail if it appears.

**A key on disk.** Production refuses to start a file fallback if the keychain cannot be opened. `SPNDR_KEYSTORE=memory` is an explicit test switch and writes plaintext. Do not set it for real keys.

**Spending past a cap.** The check and the reservation are one sqlite transaction. A second in-flight request sees the first reservation. When an app has a cap and the request does not set an output limit, Spndr reserves only what the remaining headroom can pay and injects that `max_tokens`, so one call cannot overrun the cap. Unknown models are priced at $150 / $600 per million tokens. Paths Spndr cannot price (images, files, audio, batch, fine-tuning) are refused. Settlement uses provider usage, including OpenRouter `usage.cost` and Anthropic cache tokens, when it is present. A call that ends with no usage, including a timeout or a disconnect, is charged the reservation rather than $0.

**A held approval.** The body stays in the daemon process. The queue row stores the estimate and the model. Timeout denies the request and releases the reservation. Restarting the daemon drops in-memory holds; expired rows are marked expired on the next open.

**DNS rebinding.** The Host check rejects a name that is not `localhost` or `127.0.0.1`.

## What this does not cover

- A malicious local process, or malware running as the same user.
- The provider's own logs. Spndr forwards the request there on purpose.
- A person looking at the screen while a pairing code or a new app token is displayed.
- Publishing packages or a Homebrew tap. Those steps need the owner's credentials and are not done from this repository's CI.

## Operator choices that weaken this

`SPNDR_UPSTREAM_*` sends the provider key to whatever URL you set. The daemon logs a warning when one is set. `SPNDR_KEYSTORE=memory` stores keys in `keystore.json`. Both are for tests.
