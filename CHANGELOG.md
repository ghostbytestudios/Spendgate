# Changelog

## 0.1.0

- Local `spndr` CLI and a daemon that proxies OpenAI, Anthropic, OpenRouter, and Ollama on `127.0.0.1`.
- Provider keys in the OS keychain. App tokens (`spndr_…`) stored as hashes.
- Daily and monthly spend caps, with 402 when an estimate would exceed a cap.
- Sqlite usage log of tokens, cost, app, provider, model, and status. No request or response content.
- GitHub Actions checks for lint, types, tests, daemon health, caps, and the usage log.
- `/api/v1` requires the local admin token or a paired dashboard session. App tokens cannot call it.
