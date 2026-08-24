# Changelog

All notable changes to `pi-ox-alpha-rate-limit-retry` will be documented in this file.

## [1.0.0] - 2026-08-24

### Added
- Initial release of `pi-ox-alpha-rate-limit-retry`.
- Transparent stream-layer retry engine with exponential backoff and jitter for `stealth/ox-alpha` and related models.
- Native stealth header stripping via `before_provider_headers` hook (strips OpenRouter attribution and OpenAI Stainless SDK fingerprinting headers).
- Environment variable configuration for max attempts, base backoff, cap delay, jitter, and header stripping.
- Clean session message rewrite on exhaustion.
