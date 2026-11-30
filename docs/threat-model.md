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

**A website in the browser.** It cannot read the session cookie (`HttpOnly`). A cross-site POST that looks like a browser request is rejected unless it has the cookie and the CSRF token. JSON requests from another origin fail the CORS preflight because Spndr does not send `Access-Control-Allow-Origin`. Provider key list responses to the browser omit the last four characters. The key itself is never in a response.

**A prompt in the log.** The sqlite schema has no column for request or response bodies. The daemon log records provider, app, status, and cost. Tests grep the database and the log for a known prompt and fail if it appears.

**A key on disk.** Production refuses to start a file fallback if the keychain cannot be opened. `SPNDR_KEYSTORE=memory` is an explicit test switch and writes plaintext. Do not set it for real keys.

**Spending past a cap.** The check and the reservation are one sqlite transaction. A second in-flight request sees the first reservation, including one opened before the current UTC day. When the app has a cap and the call can generate text, a missing output limit is priced at the model's maximum output, then lowered until the worst case fits the remaining headroom. Spndr writes that budget onto the request as `max_tokens`, `max_completion_tokens`, `max_output_tokens`, or Ollama's `num_predict`, matching the provider and the endpoint. If one output token still does not fit, Spndr returns 402 and does not call the provider. The reservation is refreshed while the request is in flight, including an approval wait, and removed when the request settles. A leftover from a crash is dropped when the daemon starts. A hold that stops being refreshed stops counting after 15 minutes. Settlement uses the provider's usage when it is present. A response with no usage block keeps the reserved estimate, so the logged cost matches the worst case that was held for that call.

**A held approval.** The body stays in the daemon process. The queue row stores the estimate and the model. Timeout denies the request and releases the reservation. Restarting the daemon drops in-memory holds; expired rows are marked expired on the next open.

**DNS rebinding.** The Host check rejects a name that is not `localhost` or `127.0.0.1`.

## What this does not cover

- A malicious local process, or malware running as the same user.
- The provider's own logs. Spndr forwards the request there on purpose.
- A person looking at the screen while a pairing code or a new app token is displayed.
- Publishing packages or a Homebrew tap. Those steps need the owner's credentials and are not done from this repository's CI.

## Operator choices that weaken this

`SPNDR_UPSTREAM_*` sends the provider key to whatever URL you set. The daemon logs a warning when one is set. `SPNDR_KEYSTORE=memory` stores keys in `keystore.json`. Both are for tests.
