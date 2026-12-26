![Clawdvisor icon](assets/clawdvisor-icon.png)

# Clawdvisor: independent review and consult

**Unofficial community plugin.** Clawdvisor is an independent, owner-published OpenClaw plugin. It is not part of OpenClaw core. Its runtime plugin id is `advisor-ext` and its tool name is `consult_advisor` — the package is published as `clawdvisor` to avoid colliding with OpenClaw's bundled `advisor` extension, which reviews agent work on the same model as the agent (same-model drift review). Clawdvisor adds **independent-model** watchdog reviews and an on-demand `consult_advisor` tool the main model can call at decision points. (As of the 2026-12 audit, a separately published package named `openclaw-advisor-plugin` exists with runtime id `advisor`; the name `advisor-ext` does not collide with it. Treat that as audit-time information.)

Two triggers, one engine:

- **Watchdog** — periodically reads the transcript of tracked sessions on a configured review model and, when warranted, steers the active run with one short correction.
- **Tool** — `consult_advisor` walks an ordered advisor chain (provider models and/or a restricted headless Claude CLI), gated by an owner rank table. The tool is hidden unless the active main model is ranked.

## Requirements

- OpenClaw **2026.12.4 or newer** (the version this package was validated against; older gateways are untested).
- Node.js `^24.22.1 || >=26.12.1` (the code uses `Array.prototype.toSorted` and `AbortSignal.any`).
- The optional `claude-cli` advisor requires a locally installed Claude Code CLI (developed against v2.1.337) and `ANTHROPIC_API_KEY` in the gateway's environment. Existing interactive Claude logins (OAuth/keychain) are not used by this route.

## Install and activation

Install the package, then enable it explicitly in the gateway config. Installing does not grant any permission:

```bash
openclaw plugins install clawhub:@rohituteja/clawdvisor@0.2.5
```

The plugin ships `enabledByDefault: false`; nothing runs until the owner enables the entry and grants the permissions below.

## Required grants and minimal model config

Merge this fragment into the gateway config (it is a fragment, not a complete config). Replace `provider/main-model` and `provider/review-model` with real ids; `allowedModels` must list every configured provider-backed review/chain model.

```json
{
  "plugins": {
    "entries": {
      "advisor-ext": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true
        },
        "llm": {
          "allowModelOverride": true,
          "allowedModels": ["provider/review-model"]
        },
        "config": {
          "mode": "both",
          "reviewModel": "provider/review-model",
          "advisorModels": ["provider/review-model"],
          "modelRanks": {
            "provider/main-model": 10,
            "provider/review-model": 20
          },
          "defaultOn": false,
          "sessionKeys": ["agent:main:<channel>:direct:<id>"],
          "excludePatterns": [":group:"],
          "maxCallsPerRun": 5
        }
      }
    }
  },
  "agents": {
    "entries": {
      "main": {
        "tools": {
          "alsoAllow": ["consult_advisor"]
        }
      }
    }
  }
}
```

`claude-cli` in `advisorModels` is a subprocess sentinel, not a provider model id; do not add it to `allowedModels`. The `llm.complete` → `subagent.complete` fallback path needs the broader `plugins.entries.advisor-ext.subagent.allowModelOverride` / `allowedModels` grants, which are deliberately **not** included in this minimal snippet; grant them only if the selftest tells you to.

## Configuration reference

Defaults live in the code, not in the manifest schema. Live config edits apply on the next trigger; no restart needed.

| Key | Type | Code default | Notes |
| --- | --- | --- | --- |
| `mode` | `"watchdog" \| "tool" \| "both"` | `"both"` | Which triggers are active. |
| `reviewModel` | string | `""` (watchdog inert) | Provider/model id used by the watchdog. Empty disables watchdog reviews. |
| `claudeBin` | string | `"claude"` | Claude CLI executable for the `claude-cli` advisor. Must be bare `claude` (resolved on PATH) or an absolute path. Owner-trusted executable. |
| `reviewReasoning` | string | unset | Optional reasoning value (e.g. `high`) sent to provider models. Omitted from requests when unset. Set it to a value your provider supports. |
| `everyMinutes` | int 0–1440 | `30` | Watchdog review interval. `0` disables time triggers. |
| `everyToolCalls` | int 0–1000 | `0` | Review after N tool calls. `0` disables. Setting both intervals to `0` means no watchdog reviews. |
| `sessionKeys` | string[] | `[]` | Allowlist of session keys to track, e.g. `agent:main:<channel>:direct:<id>`. Limits automatic reviews only, not `consult_advisor`. |
| `defaultOn` | boolean | `false` | When true, track every session except those matching `excludePatterns`. |
| `ignoreAgents` | string[] | `[]` | Agents to leave alone, by name, e.g. `["trading"]`. Matches the agent id or the bot account in `agent:<id>:<channel>:<account>:...`. Ignored agents get no reviews and no `consult_advisor` tool. |
| `excludePatterns` | string[] | `[":group:"]` | Session-key substrings to leave alone: no reviews and no `consult_advisor` tool. The default matches group chats (`:group:`), not channel rooms (`:channel:`). |
| `logSessionKey` | string | — | **Deprecated and ignored**; retained through 0.2.x for config compatibility. Reviews are audited via structured log lines. |
| `advisorModels` | string[] | `[]` | Ordered consult chain. Provider ids and/or the sentinel `claude-cli`. Empty means the tool has no eligible advisor. |
| `modelRanks` | object | `{}` | Owner rank table: `provider/modelId -> number`. An advisor qualifies when its rank ≥ the main model's rank. An unranked main model hides the tool. |
| `toolTimeoutMs` | int 1000–85000 | `75000` | Per-consult budget; clamped to 85 s to stay under the host's 90 s tool timeout. |
| `maxCallsPerRun` | int 0–100 | `5` | Consult cap per run. `0` means unlimited — an explicit opt-in to unbounded per-run cost. |

## Model ranks and discovery

The tool is hidden for any main model whose exact id is not in `modelRanks`. Find the ids:

```bash
# read-only model discovery
openclaw models list
```

Copy the exact `provider/model` id of the main model into `modelRanks`, then each advisor id. Give every advisor a rank **at least as high** as the main model's rank; list advisors in preferred fallback order. If you add `claude-cli`, rank it against the actual default Claude model on that installation — not an assumed universally strongest model. A plugin warning in the gateway log names the active main model id when the tool is hidden for it.

## Tool states

`consult_advisor` answers with one of three states:

- **advised** — guidance text; apply it unless a specific tool result contradicts it.
- **declined** — the advisor had nothing concrete to add; continue.
- **unavailable** — no eligible model, excluded session, timeout, provider failure, or unparseable reply. Continue without advice; do not retry in the same turn.

Failures never block the agent loop. An unknown main-model rank hides the tool entirely.

## Data flow and permissions

- The **watchdog** sends a structured, escaped transcript of the tracked session to the configured `reviewModel`: whole call/result groups for the most recent tool calls (up to 10), plus the pinned first and last user requests, assembled within a 24,000-char budget. The **tool** sends the same shape of transcript, with a larger budget, to each advisor in the chain until one answers.
- Conversation content is **untrusted evidence** and is **not secret-masked**. Assume anything visible in the session — tool output, file excerpts, fetched web pages — can reach every configured advisor model. Exclude sensitive sessions via `excludePatterns`/`ignoreAgents` (`sessionKeys` does not limit `consult_advisor`), and never publish real logs. Exclusions match the session key only, so a session with its own key, such as a subagent started from an excluded chat, is not covered.
- Gateway logs include session keys (they contain channel user ids); they stay on your machine.
- The **`claude-cli` route spawns a process** (`claude -p`, prompt on stdin, argv array, no shell) with hardening enforced in code: `--tools ""`, `--strict-mcp-config`, `--no-session-persistence`, `--setting-sources ""`, `--mcp-config '{"mcpServers":{}}'`, and an environment allowlist limited to `PATH`, `HOME`, `LANG`, `ANTHROPIC_API_KEY`. Before any transcript is written to the child's stdin, the plugin verifies the executable's `--help` declares every required flag; verification failure fails the route closed.
- `--setting-sources ""` makes the child skip ambient settings, plugins, memory and hooks, but **org-managed hooks are outside this plugin's control**; verify their behavior on your installation before enabling the route. No claim is made of universal secret redaction, zero disk writes by the CLI, or protection from managed hooks.

## Costs and limits

Approximate selection budgets (characters ÷ 4; prompts, output, and provider-side reasoning add on top; clipping means these are selection budgets, not exact serialized byte caps):

| Path | Selection budget | Approx. tokens |
| --- | --- | --- |
| Watchdog review (per review) | 24,000 chars | ≈ 6,000 |
| `consult_advisor` (per call) | 240,000 chars | ≈ 60,000 |

- Per-run cap `maxCallsPerRun` defaults to 5; `0` is unlimited by design.
- Each consult is bounded by `toolTimeoutMs` (default 75 s, hard cap 85 s).
- The watchdog with `defaultOn: true` reviews every non-excluded session every `everyMinutes`; leave it off until you trust the cost.
- Cache reuse across reviews is not guaranteed.

## Testing and troubleshooting

Enable `"selftest": true` to run t1–t6 at service start. Meanings: t1 transcript read access (a FAIL with `messages=0` is normal when `gateway.roles` is set: reviews then use the running turn's messages, held in memory until the turn ends), t2 review-model reachability (SKIPs while `reviewModel` is unset), t3 steering (always SKIP at start — needs a live run; verify the log line `advisor-ext: correction steered` during a long turn), t4 parser fixtures, t5 rank-table sanity (needs at least one main-model id in `modelRanks` that is not itself an advisor), t6 advisor availability. For `claude-cli`, t6 runs `claude --version`: it proves the executable is present, not that isolation holds. Selftests that ping models are billable; `--version` is not. The test suite in `test/` runs under `node --test` with a stub SDK and needs no gateway.

Common symptoms: tool invisible to the model → `tools.alsoAllow` grant; tool hidden at runtime → session excluded, or main model missing from `modelRanks` (check the warn line); reviews never fire → check `mode`, `sessionKeys`/`defaultOn`, intervals; `no_eligible_model` → advisor ranks below main, or empty chain.

## Attribution and maintenance

Adapted from OpenClaw's bundled advisor; the review instructions have since diverged and are maintained here. Copyright (c) 2026 OpenClaw Foundation. Distributed under the MIT License (see `LICENSE`).

Compatibility policy: the `openclaw.compat` metadata in `package.json` records the tested gateway baseline (2026.12.4). Breaking plugin-API changes upstream will be tracked in minors; the watchdog prompt is versioned with this package.
