# JSON output

[← back to README](../README.md)

Every command below prints JSON with `--json` (`config get` too). This is the contract the macOS
menu bar app uses, and anyone can build a tray app for Windows or Linux on it.

All outputs have:

| Field | Type | Meaning |
|---|---|---|
| `schema` | number | `1`. Bumped only when a field is removed, renamed or changes meaning. New fields can appear at any time. |
| `version` | string | tokleak version that wrote it |

Times are ISO 8601 strings in UTC. Money is USD at API list prices (an estimate, not your bill).
`Usage` is `{ input, output, cacheRead, cacheWrite, cacheWrite1h? }` in tokens.

## `tokleak usage --json`

Claude Code only, all projects, subagent transcripts included. Reads sessions changed in the last
7 days. Estimate from local transcripts.

| Field | Type | Meaning |
|---|---|---|
| `now` | string | when it was computed |
| `window` | object \| null | the current 5-hour window, null when idle |
| `window.start`, `window.end` | string | a window starts at its first message rounded down to the hour and lasts 5 hours; the next one starts at the first message after it ends |
| `window.tokens` | Usage | tokens in the window so far |
| `window.costUsd` | number | cost of those tokens |
| `window.requests` | number | API requests |
| `week` | object | same fields as `window` (no `end`), for the last 7 days |
| `latest` | object \| null | the most recently active session with a usable last response |
| `latest.sessionId` | string | |
| `latest.project` | string? | folder name only |
| `latest.lastResponseAt` | string | |
| `latest.ttl` | `"5m"` \| `"1h"` | cache lifetime the session writes with |
| `latest.expiresAt` | string | when its prompt cache goes cold |
| `latest.cacheSecondsLeft` | number | 0 when cold, never more than the lifetime |
| `latest.contextTokens` | number | what the next prompt sends |
| `plan.id` | string | `none`, `pro`, `max5x`, `max20x` or `custom` (`tokleak config set plan.id …`) |
| `plan.budgetUsd` | number | the user's own budget for a 5-hour window; 0 = not set |
| `plan.windowPercent` | number \| null | `window.costUsd / budgetUsd`, null without a budget. Anthropic does not publish plan limits, so tokleak sets no default budget. |

## `tokleak config get --json`

`{ schema, version, config }` where `config` is the effective `~/.tokleak/config.json` with defaults
filled in: `config.guards.{resume,trim,reread,retry}` and `config.plan`. Change values with
`tokleak config set <key> <value>`; `tokleak config` lists the keys. Unknown keys and bad values
exit with code 1 and a message on stderr.

## `tokleak guard status --json`

| Field | Type | Meaning |
|---|---|---|
| `user.file` | string | user settings file (`~/.claude/settings.json`) |
| `user.exists` | boolean | |
| `user.hooks` | string[] | hook events with a tokleak hook installed; empty = guards not installed |
| `user.statusline` | boolean | status line is `tokleak statusline` |
| `config` | object | as in `config get` |
| `interventions` | number | guard events recorded so far |

## `tokleak gain --json`

`{ schema, version, installedAt?, guards, comparison? }` (`installedAt` and `comparison.installedAt` are epoch milliseconds). `guards[]` has one entry per guard with
interventions and estimated savings; `comparison` holds avoidable cost per session before and after
install. Missing `installedAt` means the guards were never installed.

## `tokleak --json` (report)

`{ schema, version, ... }` with the full report: totals, avoidable cost, patterns and findings.
Use `--since 24h` for "today".
