# Changelog

All notable changes to `pi-stealth` will be documented in this file.

## [1.0.0] - 2026-08-24

### Added
- Initial release of `pi-stealth`.
- **Extensible Provider Resolver Architecture** supporting modular resolvers (`openrouter`, `nvidia`, `cloudflare`, `anthropic`, `universal`).
- **Zero-Fingerprint Header Stripper**: Hooks `before_provider_headers` to eliminate OpenRouter attribution, OpenAI Stainless SDK metadata, and session affinity tracking.
- **Universal Rate-Limit Retry Engine**: Intercepts HTTP 429 and provider burst errors with jittered exponential backoff (up to 20 attempts by default).
- Environment variable configuration for max retries, base backoff, cap delay, jitter, and header stripping.
- Clean session message formatting upon retry budget exhaustion.
