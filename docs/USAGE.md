# Usage reference

[← back to README](../README.md)

## Why this matters: context carry

Every tool result an agent reads stays in its context window. On **every later request** the whole
context is sent again, billed as cache reads. A 24k-token test log read at turn 3 of a 70-turn
session is paid for ~65 more times. Cache reads are cheap per token, but long agent sessions make
this the largest hidden cost, and the fix is usually one flag (`--quiet`, `| tail -50`) or reading
a range instead of a whole file.

## What it detects

| Detector | Finds | Typical fix |
|---|---|---|
| `carry` | Large tool results re-sent on every later request until the session ends or compacts | Trim output, read ranges, delegate exploration to a subagent |
| `huge-output` | Single tool results over 10k tokens | Quiet/summary flags, pagination, filters |
| `reread` | The same file (and range) read again while the earlier copy is still in context and unchanged. Windows drive paths match across slash styles. | Refer back instead of re-reading |
| `cache-miss` | Requests that rebuilt the prompt cache mid-session: after a break longer than the cache lifetime, a model switch, or a change early in the prompt (CLAUDE.md, MCP servers) | `/compact` before stepping away, pick the model up front, don't edit CLAUDE.md mid-session |
| `retry-loop` | The same call failing 3+ times in a row with no edit or success in between; each extra attempt is a full request | Read the error first; put the working command or setup step in `CLAUDE.md` / `AGENTS.md` |

Findings are grouped into **patterns**, the habit behind them: `Bash: npm test`, `Read: *_dump.md`,
`mcp__postgres__query`. Fix one pattern and every finding in it goes away. `--flat` lists individual findings.

Each finding comes with tokens and an estimated dollar amount. Duplicated history from resumed or
forked sessions is billed once, and waste is never counted twice across detectors.

## Options

```bash
npx tokleak                    # sessions from the current directory, last 7 days
npx tokleak --all --since 30d  # every project, last 30 days
npx tokleak --agent codex      # Codex CLI sessions only
npx tokleak --session ~/.claude/projects/<project>/<id>.jsonl
npx tokleak --json > report.json
npx tokleak --detectors carry --top 20
npx tokleak --flat              # individual findings instead of patterns
```

| Option | Default | |
|---|---|---|
| `--all` | off | all projects instead of the current directory |
| `--since <dur>` | `7d` | `30m`, `24h`, `7d`, `2w` |
| `--agent <name>` | `all` | `claude`, `codex` or `all` |
| `--session <file>` | | analyze specific transcripts (repeatable; Codex rollouts are detected) |
| `--top <n>` | `10` | patterns (or findings) to print |
| `--flat` | off | list individual findings instead of patterns |
| `--detectors <ids>` | all | comma-separated |
| `--no-subagents` | off | skip subagent transcripts |
| `--redact` | off | replace paths with `…/file`, command arguments with `…`, and session titles with their short id; leave out project folders |
| `--json` | off | machine-readable report |
| `--pricing <file>` | built-in | JSON map of model prefix → `{input, output, cacheRead, cacheWrite}` in USD per million tokens |
| `--claude-dir <dir>` | `$CLAUDE_CONFIG_DIR` or `~/.claude` | |
| `--codex-dir <dir>` | `$CODEX_HOME` or `~/.codex` | |

### As a library

```ts
import { discoverClaudeSessions, parseClaudeSession, analyze } from 'tokleak';

const files = await discoverClaudeSessions(undefined, { sinceMs: Date.now() - 7 * 864e5 });
const sessions = await Promise.all(files.map((f) => parseClaudeSession(f.file, f.parentId)));
const report = analyze(sessions);
console.log(report.totals.wastedUsd, report.findings[0]);
```

## How accurate is it?

- **Totals** come from the exact `usage` numbers in the transcripts, priced at Anthropic list
  prices. On a Claude subscription you don't pay these amounts; read them as API-equivalent cost.
- **Cache writes** are priced by lifetime: 1-hour writes (what Claude Code uses) at 2× input, 5-minute
  writes at 1.25× input.
- **Tool output sizes** are estimated at ~4 characters per token, so per-finding numbers are
  estimates.
- **"Avoidable"** assumes a trimmed output would keep ~1k tokens. It's a heuristic meant to rank
  what to fix first, not an invoice.

