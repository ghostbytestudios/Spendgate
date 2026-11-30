# Proxy

The daemon listens on `127.0.0.1:8787` unless `spndr start --port` says otherwise.

`GET /health` returns `{ "ok": true, "service": "spndr", "version", "pricingVersion", "uptimeSeconds" }`.

The same process serves `/api/v1` for the CLI. See [api.md](api.md).

## Routes

The prefix is stripped and the rest of the path and query string are appended to the provider base URL.

| Request path                         | Upstream                                        |
| ------------------------------------ | ----------------------------------------------- |
| `/openai/v1/chat/completions`        | `https://api.openai.com/v1/chat/completions`    |
| `/anthropic/v1/messages`             | `https://api.anthropic.com/v1/messages`         |
| `/openrouter/v1/chat/completions`    | `https://openrouter.ai/api/v1/chat/completions` |
| `/ollama/api/chat` or `/ollama/v1/…` | `http://127.0.0.1:11434/...`                    |

## Authentication

The app sends `Authorization: Bearer spndr_...` or `x-api-key: spndr_...`. Spndr looks up the hash.
Unknown or missing tokens get **401** and the provider is not called.

The provider key is added on the way out:

- OpenAI and OpenRouter: `Authorization: Bearer <provider key>`
- Anthropic: `x-api-key: <provider key>` and `anthropic-version: 2023-06-01` when the client did not set one
- Ollama: no provider key

A missing provider key is **401** with `error.type` of `provider_key_missing`.

## Streaming and errors

Response bytes are copied through as they arrive for `text/event-stream` and for
`application/x-ndjson` (and `application/ndjson`). Ollama's `/api/chat` and `/api/generate` stream
NDJSON when `stream` is omitted. `stream: false` is one JSON object and is buffered.

Hop-by-hop headers are removed in both directions: `Connection` and any header it names,
`Keep-Alive`, `Proxy-*`, `TE`, `Trailer`, `Transfer-Encoding`, and `Upgrade`. `Expect`, `Host`, and
`Content-Length` are also removed on the way out. The body Spndr sends is the one it re-encoded, and
Node's fetch rejects those headers. `Content-Encoding` is not copied back, because Node has already
decoded the body.

`Cookie`, `Origin`, `Referer`, and `Sec-Fetch-*` are not forwarded. The client's Spndr token
(`Authorization` or `x-api-key`) is removed. The only credential added upstream is the provider key
Spndr injects.

Non-2xx responses from the provider are passed through so SDKs see the provider's error. If the
provider cannot be reached, Spndr returns **502**. If the attempt exceeds the timeout (120 seconds,
or 10 minutes for a stream), Spndr returns **504**.

Request bodies are limited to 10 MB (**413**). `SIGTERM` stops new connections, waits up to 5 seconds
for in-flight work, then aborts what is left.

## Settlement

OpenAI-compatible streams get `stream_options.include_usage: true` added when the client set
`stream: true` and did not already ask for usage. Anthropic usage is read from `message_start` and
`message_delta`. Ollama usage is read from `prompt_eval_count` and `eval_count`, including the last
line of a native NDJSON stream.

The logged cost uses the price table. Actual token counts replace the estimate. A reservation that
outlives the process (a crash mid-request) expires after 15 minutes and stops counting against the cap.
