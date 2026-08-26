# Changelog

All notable changes to `pi-stealth` will be documented in this file.

## [1.0.1] - 2026-08-26

### Fixed
- **Silent Terminal TUI**: Removed raw stdout `console.log` from the retry loop and startup to prevent terminal screen pollution and duplicated `⠧ Working...` spinner lines in the input box.
- **Robust 429 Error Detection**: Added universal error classification covering HTTP status codes, structured JSON error bodies, and provider-specific error phrases.
- **Debug Mode**: Gated diagnostic logging behind `PI_STEALTH_DEBUG=1` so normal interactive chat flow stays 100% clean and pristine.

## [1.0.0] - 2026-08-24

### Added
- Initial release of `pi-stealth`.
- **Extensible Provider Resolver Architecture** supporting modular resolvers (`openrouter`, `nvidia`, `cloudflare`, `anthropic`, `universal`).
- **Zero-Fingerprint Header Stripper**: Hooks `before_provider_headers` to eliminate OpenRouter attribution, OpenAI Stainless SDK metadata, and session affinity tracking.
- **Universal Rate-Limit Retry Engine**: Intercepts HTTP 429 and provider burst errors with jittered exponential backoff (up to 20 attempts by default).
- Environment variable configuration for max retries, base backoff, cap delay, jitter, and header stripping.
- Clean session message formatting upon retry budget exhaustion.
