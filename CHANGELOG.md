# Changelog

## 0.2.1

- Fix: `--bare` prevented the Claude Code CLI from loading OAuth/subscription credentials, making
  the `claude-cli` advisor rank unavailable ("Not logged in") on subscription-auth installs.
  Ambient settings/hooks remain blocked via `--setting-sources ""`; capability preflight and the
  environment allowlist are unchanged.

## 0.2.0

- Prepare the first public package with explicit compatibility and runtime dependency metadata.
- Remove deployment-specific paths, model ids, rank tables and configuration defaults.
- Add configurable Claude executable selection and optional provider-specific review reasoning.
- Restrict Claude consults to no built-in tools, an empty MCP set, restricted settings sources,
  an allowlisted environment and disabled session persistence; fail closed if required controls
  cannot be verified.
- Keep watchdog reviews inert until a review model is configured; explain hidden tools with
  the active main model id.
- Retain ignored logSessionKey configuration for 0.2.x migration compatibility.
- Add parser and hardening regression tests, setup instructions, permission grants,
  privacy/cost documentation and upstream MIT attribution.
