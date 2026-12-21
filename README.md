<div align="center">

# tokleak

**See why your coding agent burned tokens, and stop it next time.**

Claude Code · Codex CLI · runs locally, sends nothing

[![npm](https://img.shields.io/npm/v/tokleak.svg?color=cb3837)](https://www.npmjs.com/package/tokleak)
[![CI](https://github.com/omerfarukkzl/tokleak/actions/workflows/ci.yml/badge.svg)](https://github.com/omerfarukkzl/tokleak/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

</div>

```bash
npx tokleak
```

```
tokleak · 1 session · 3.3M tokens · ~$0.98 est.
Avoidable: ~$0.73 (75%)

Top 3 of 3 patterns (6 findings · 100% of avoidable)
  1.   $0.42  Bash: npm test
              2 findings in 1 session · carry, huge-output
  2.   $0.21  mcp__postgres__query
              2 findings in 1 session · carry, huge-output
  3.   $0.10  Read: cart.service.ts
              2 findings in 1 session · carry, reread

What to change
  • Trim command output (`| tail -50`, `| grep -m20 ERROR`, `--quiet`) or redirect it to a file and grep it.
  • Ask the MCP tool for a narrower result (filters, limits, fields).
```

<sub>Output (some lines left out) from the synthetic transcript in [`test/fixtures`](test/fixtures/demo-session.jsonl).</sub>

Cost dashboards tell you a session cost $14. tokleak tells you $6 of it was one `npm test` log
re-sent 140 times, and what to change.

## Three steps

| | Command | What you get |
|---|---|---|
| **1. See** | `npx tokleak` | Where the tokens went, grouped by the habit behind them, with a fix for each |
| **2. Fix** | `npx tokleak guard install` | Claude Code hooks that stop the waste while you work |
| **3. Prove** | `npx tokleak gain` | What the guards saved, and avoidable cost before vs after install |

`npx tokleak doctor` proposes setup changes for what it found (`--apply` makes them, with a backup).

## What the guards do

| Guard | When | What happens |
|---|---|---|
| **Resume** | You come back after the prompt cache expired | Holds that one prompt and shows what it would cost (~$1.73 for 216k tokens). Send it again to go ahead. |
| **Trim** | A Bash or MCP result is 4k+ tokens | Keeps the first and last 60 lines and every error line; the full text is saved to a file |
| **Re-read** | The agent reads an unchanged file again | Denied once: "unchanged since you read it 5 min ago" |
| **Retry** | The same command fails a third time | The agent is told to change approach or ask you |

Plus a status line: `ctx 214k · cache 38m · $3.10`, so you can `/compact` before stepping away.

Each guard can be tuned or turned off; any error lets the prompt through.
Details: [docs/GUARDS.md](docs/GUARDS.md).

## What it finds

| Detector | Finds |
|---|---|
| `cache-miss` | The prompt cache rebuilt mid-session: after a break, a model switch, or a CLAUDE.md edit |
| `carry` | Large tool results re-sent on every later request |
| `huge-output` | Single tool results over 10k tokens |
| `reread` | The same file read again while it is still in context |
| `retry-loop` | The same call failing 3+ times in a row |

Duplicate history from resumed sessions is billed once, and nothing is counted twice.

## Usage

```bash
npx tokleak                    # this project, last 7 days
npx tokleak --all --since 30d  # every project, last 30 days
npx tokleak --agent codex      # Codex CLI only
npx tokleak --redact --json    # shareable, machine-readable
```

All options, the library API and how the numbers are estimated: [docs/USAGE.md](docs/USAGE.md).
Building a UI? `tokleak usage --json`, `config get --json` and `guard status --json` are documented
in [docs/JSON.md](docs/JSON.md).

> [!TIP]
> Guards run as hooks. Install globally (`npm i -g tokleak`, then `tokleak guard install`) and each
> hook takes about 0.1 s instead of 0.8 s through `npx`.

## macOS menu bar app

A menu bar app shows the current 5-hour window's cost, how long the prompt cache stays warm, and guard
switches. Optional real plan limits, off by default. See [apps/macos](apps/macos/README.md).

## Supported agents

| Agent | Report | Guards |
|---|---|---|
| Claude Code, incl. subagents | ✅ | ✅ |
| Codex CLI | ✅ (tokens; prices via `--pricing`) | planned |
| Gemini CLI | planned ([#12](https://github.com/omerfarukkzl/tokleak/issues/12)) | |

## Privacy

The CLI reads files on your machine and makes no network requests. (The macOS app makes one
request to Anthropic only if you turn on live plan limits.) Reports contain paths and
commands from your sessions, so use `--redact` before sharing. Settings are only changed by
`guard install` and `doctor --apply`, always with a backup.

## Contributing

Issues and PRs welcome, see [CONTRIBUTING.md](CONTRIBUTING.md). A (redacted) transcript snippet
that breaks parsing is especially useful. Roadmap: [docs/PLAN-v0.4.md](docs/PLAN-v0.4.md).

[MIT](LICENSE)
