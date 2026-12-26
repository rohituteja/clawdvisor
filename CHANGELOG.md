# Changelog

## 0.2.5

- Fix: with `gateway.roles` set, OpenClaw returns an empty chat to a local plugin's background read, so every
  automatic review was skipped with `empty transcript`. Reviews now fall back to the running turn's messages,
  collected from the `llm_input` and `before_message_write` hooks.
- Setups without `gateway.roles` are unchanged: the stored chat is still read first and wins when it is readable.
- The collected messages stay in memory, are dropped when the turn ends, and are never collected for excluded
  sessions or ignored agents.

## 0.2.4

- Fix: `consult_advisor` ignored `excludePatterns`, so an excluded session could still send its transcript to an advisor model.
- Behaviour change: `consult_advisor` is no longer offered in excluded sessions, which by default means group chats (`:group:` keys).

## 0.2.3

- Feature: `ignoreAgents` lists agents or bot accounts to leave alone by name: no reviews, no consult tool.

## 0.2.2

- Feature: evidence-first watchdog review instructions (prompt v2), replacing the bundled advisor wording.
- Feature: watchdog renderer (renderer v3) sends whole call/result groups for the last ≤10 tool calls,
  pins the first and last user requests (6,000-char clip), marks pending and orphaned calls, and
  assembles the transcript within a 24,000-char budget (was 60,000). On a 45-window held-out corpus:
  seeded-error detection 6/18 → 14/18 (glm-5.4) and 15/18 (deepseek-1214), false steers 6 → 3,
  per-review input cost ~5x lower.
- Known limitation: individual transcript rows are no longer clipped. If the newest call/result group
  alone exceeds the remaining budget (~11.7k chars), the watchdog review falls back to the pinned
  requests with recent evidence omitted (fail-quiet: no false steer, reduced detection on very large
  turns). Row-level clipping and a re-run of the evaluation are planned for a later release.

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
