# pi-ox-alpha-rate-limit-retry

A [pi](https://github.com/eartheater/pi-coding-agent) extension that provides **transparent stream-layer retries** and **stealth header stripping** for `stealth/ox-alpha` models and OpenRouter endpoints.

---

## Features

1. **Stealth Header Stripping**
   - Intercepts outgoing HTTP requests before they leave your machine.
   - Drops all OpenRouter attribution tracking (`X-OpenRouter-Title`, `HTTP-Referer`, `X-OpenRouter-Categories`).
   - Drops all OpenAI Stainless SDK fingerprinting metadata (`X-Stainless-*`, `User-Agent`, `Accept`).
   - Requests leave with only essential headers: `Authorization: Bearer <key>` and `Content-Type: application/json`.

2. **Transparent Rate-Limit Retries (429)**
   - Intercepts rate limits (`429`, `rate limit`, `too many requests`, `throttled`, `quota`, `busy`).
   - Exponential backoff with jitter (2s → 4s → 8s → 16s → 32s → 60s cap).
   - Up to **20 attempts** by default (~5–6 min wall-clock) before giving up, bypassing Pi's 3-attempt ceiling.
   - Only retries errors that arrive *before* content begins streaming.

3. **Session & History Protection**
   - Retries happen transparently inside the stream wrapper without cluttering session logs.
   - Exhaustion errors are cleanly rewritten without corrupting conversation history or triggering double-retries.

---

## Configuration (Env Vars)

Tunable via environment variables without editing `settings.json`:

| Variable | Alias | Default | Description |
|---|---|---|---|
| `OX_ALPHA_RETRY_MAX` | `STEALTH_RETRY_MAX` | `20` | Max attempts per burst before giving up |
| `OX_ALPHA_RETRY_BASE_MS` | `STEALTH_RETRY_BASE_MS` | `2000` | Base backoff delay in milliseconds |
| `OX_ALPHA_RETRY_CAP_MS` | `STEALTH_RETRY_CAP_MS` | `60000` | Max backoff delay per retry in milliseconds |
| `OX_ALPHA_RETRY_JITTER` | `STEALTH_RETRY_JITTER` | `0.2` | Jitter fraction applied to delays (`0.0` – `1.0`) |
| `OX_ALPHA_STRIP_HEADERS` | `STEALTH_STRIP_HEADERS` | `true` | Enables/disables stealth header stripping |

---

## Matching Logic

The extension automatically activates for:
- Providers: `stealth/ox-alpha`, `stealth`, `ox-alpha`, `0x-alpha`, `stealth-ox-alpha`
- Model IDs starting with or containing: `stealth/ox-alpha`, `ox-alpha/`, `0x-alpha/`, `stealth/`
- Base URLs containing: `ox-alpha`, `0x-alpha`

---

## Installation

### Option 1 — Install via Git URL
```bash
pi install git:github.com/<owner>/pi-ox-alpha-rate-limit-retry@v1
```

### Option 2 — Drop Directly Into Pi Extensions
```bash
cp extensions/ox-alpha-rate-limit-retry.ts ~/.pi/agent/extensions/
```
Then run `/reload` in Pi.

---

## Verification

Upon startup or after `/reload`, verify the banner in Pi's output:
```
[ox-alpha-rate-limit-retry] loaded — stealth / ox-alpha retries: max 20, base 2000ms, cap 60000ms, jitter 20%, header stripping: enabled.
```

When hitting a rate limit, the extension will log progress:
```
[ox-alpha-rate-limit-retry] stealth/ox-alpha — 429 on attempt 1/20; 19 attempt(s) left after backoff.
```
