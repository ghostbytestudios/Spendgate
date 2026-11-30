# Proxy

The daemon listens on `127.0.0.1:8787` unless `spndr start --port` says otherwise.

`GET /health` returns `{ "ok": true, "service": "spndr", "version", "pricingVersion", "uptimeSeconds", "pid", "nonce" }`. The nonce matches `daemon.json` so `spndr stop` can tell this process from a pid that was reused.

The same process serves `/api/v1` for the CLI. See [api.md](api.md).

## Routes

The prefix is stripped and the rest of the path and query string are appended to the provider base URL.

| Request path                         | Upstream                                        |
| ------------------------------------ | ----------------------------------------------- |
| `/openai/v1/chat/completions`        | `https://api.openai.com/v1/chat/completions`    |
| `/anthropic/v1/messages`             | `https://api.anthropic.com/v1/messages`         |
| `/openrouter/v1/chat/completions`    | `https://openrouter.ai/api/v1/chat/completions` |
| `/ollama/api/chat` or `/ollama/v1/…` | `http://127.0.0.1:11434/...`                    |

## Priced paths

Spndr forwards a `POST` only when it can price the call from tokens. Anything else used to be logged from the JSON body size, which is about zero for images, audio, files, batches, and fine-tunes.

| Provider   | Priced `POST` paths                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| OpenAI     | `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`                                                                  |
| Anthropic  | `/v1/messages`                                                                                                             |
| OpenRouter | `/v1/chat/completions`                                                                                                     |
| Ollama     | `/api/chat`, `/api/generate`, `/api/embed`, `/api/embeddings`, `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings` |

`GET` and `HEAD` are read-only. `/v1/models`, `/v1/models/{id}`, and Ollama `/api/tags` are forwarded and recorded at $0. They do not need an approval.

Any other method or path returns **403** with `error.type` of `endpoint_not_priceable`. The provider is not called. If the app has an approval rule, that request is held instead, even when the token estimate is under the dollar threshold. Allowing it forwards the call. Denying it, or letting the timer expire, returns **403**.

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
provider cannot be reached, Spndr returns **502**. A call that goes quiet is aborted after the idle
timeout (120 seconds, or 10 minutes for a stream) and Spndr returns **504**. A call that keeps
sending bytes is stopped at a longer hard cap (10 minutes, or 30 minutes for a stream), also **504**.
If the client disconnects, Spndr records a client abort (**499**) and does not start the provider
call when that happens while the request is still waiting for approval.

Request bodies are limited to 10 MB (**413**). `SIGTERM` stops new work, ends dashboard SSE streams,
denies held approvals, aborts in-flight upstream requests and lets them settle (up to 5 seconds),
then closes the remaining sockets.

## Settlement

OpenAI and OpenRouter **chat completion** streams get `stream_options.include_usage: true` added when
the client set `stream: true` and did not already ask for usage. `/v1/responses` does not get that
field. The Responses API puts usage on the completed object (`usage` for a normal response,
`response.usage` on the `response.completed` stream event).

Anthropic usage is read from `message_start` and `message_delta`. `cache_creation_input_tokens` is
priced at 1.25× the model's input rate and `cache_read_input_tokens` at 0.1×. Those counts stay out
of `input_tokens`. Ollama usage is read from `prompt_eval_count` and `eval_count`, including the last
line of a native NDJSON stream.

When OpenRouter sends `usage.cost`, that USD amount is the logged cost. Otherwise the logged cost
uses the price table. Actual token counts replace the estimate. A model id that is not in the table
is priced at the most expensive known rate for the provider (`known: false` on the rate). With an
approval rule, that call is held even under the dollar threshold. When a cap applies, a request with
no output limit is priced at the model's maximum output and lowered until the worst case fits the
headroom left under the cap. That limit is written onto the request (`max_tokens`,
`max_completion_tokens`, `max_output_tokens`, or Ollama `num_predict`). The reservation stays in force
for the whole request, including an approval wait, and is refreshed while that request is in flight.
A hold opened before UTC midnight still counts against the new day. A reservation left by a crash is
dropped when the daemon starts. A hold that stops being refreshed stops counting after 15 minutes.

If the client disconnects or the call times out after the provider was contacted, Spndr settles from
the usage it already saw. With no usage block, it charges the reserved estimate, or a higher estimate
when the output bytes already streamed imply more tokens. That row is not $0. A read-only call stays $0.
