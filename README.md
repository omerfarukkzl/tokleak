# tokleak

[![CI](https://github.com/omerfarukkzl/tokleak/actions/workflows/ci.yml/badge.svg)](https://github.com/omerfarukkzl/tokleak/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/tokleak.svg)](https://www.npmjs.com/package/tokleak)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Find out *why* your coding agent burned tokens, not just how many.** Works with Claude Code and Codex CLI.

Cost dashboards tell you a session cost $14. tokleak tells you that $6 of it was one `npm test`
output that sat in the context window and was re-sent 140 times, and what to change so it doesn't
happen again.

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
     Use --flat to list individual findings.

What to change
  • Trim command output (`| tail -50`, `| grep -m20 ERROR`, `--quiet`) or redirect it to a file and grep it.
  • Use quiet/summary flags, paginate, or filter before the output reaches the agent.
  • Ask the MCP tool for a narrower result (filters, limits, fields).
  • The file is still in context; refer back to it, or note the needed lines instead of re-reading.

Costs are estimates from list prices; tool-output sizes are estimated at ~4 chars/token.
```

<sub>Output from the synthetic transcript in [`test/fixtures`](test/fixtures/demo-session.jsonl).</sub>

## Stop it before it happens (Claude Code)

The report tells you what went wrong. Three commands change your setup so it happens less:

```bash
npx tokleak doctor            # proposes changes for the waste found in your last 30 days
npx tokleak doctor --apply    # makes them (asks first, backs up every file; --undo restores)
```

**Resume guard.** The most expensive habit is coming back to a long session after a break: the
prompt cache has expired (1 h on a subscription, 5 min on an API key), so the next prompt writes
the whole context again. On the maintainer's machine that was 76% of all avoidable spend. The guard
holds that one prompt and tells you what it would cost:

```
tokleak: this session was idle for 3 h, so its 1h prompt cache expired.
Sending this prompt writes all 216k tokens of context to the cache again (~$1.73).
Cheaper: run /compact first, or /clear and continue from a short summary.
To send it anyway, submit the same prompt again. This warning shows once.
```

A held prompt never reaches the API, so it costs nothing. Send it again and it goes through.

```bash
npx tokleak guard install     # adds the hooks to ~/.claude/settings.json (--project for this repo)
npx tokleak guard status      # what is installed, and what each guard did
npx tokleak guard uninstall
```

The guard only holds prompts that would re-write at least $1 of context (set
`{"guards":{"resume":{"minUsd":2}}}` in `~/.tokleak/config.json`, or `"enabled": false`). It uses
the cost Claude Code itself reports on resume when available. Slash commands always pass. Any error
or a run longer than 2 s lets the prompt through.

**Tool guards (v0.5).** The same install adds three guards that act while the agent works:

- **Output trim.** A Bash or MCP result of 4k+ tokens is replaced by its first and last 60 lines
  plus every line that looks like an error. The full text is saved to `~/.tokleak/out/` and the
  agent is told the path, so nothing is lost. (Claude Code already moves Bash output above 30k
  characters to a file; the trim covers the band below that, and MCP results.)
- **Re-read stop.** Reading a file that has not changed since it was read in the same context
  (same range, 2k+ tokens) is denied once with "unchanged since you read it 5 min ago". Reading it
  again is allowed, in case the copy was cleared. Edits and compaction reset it.
- **Retry loop.** When the same command fails a third time, the agent is told to change approach or
  ask you instead of running it again.

Each guard has its settings under `guards.trim`, `guards.reread` and `guards.retry` in
`~/.tokleak/config.json` (`"enabled": false` turns one off). A hook takes about 0.1 s when tokleak is installed globally (`npm i -g tokleak`, then
`tokleak guard install`); through `npx` each run takes about 0.8 s.

**Status line.** `npx tokleak guard install --statusline` (or `doctor --apply`) shows how long the
cache stays warm, so you can `/compact` before you step away:

```
ctx 214k · cache 38m · $3.10 · last miss: model switch
ctx 56k · cache cold: next prompt rewrites 56k ≈ $0.45 · $0.22
```

**Did it work?** `npx tokleak gain` shows what each guard did and an estimate of what it saved,
then compares avoidable cost per session before and after the install (two windows of equal
length, per waste class):

```
tokleak gain · guards installed 2026-12-19 (7 days ago)

Guard interventions
  resume     ~$5.10  3 prompts held (1 sent anyway)
  trim       ~$0.84  22 outputs trimmed, 140k tokens kept out
  reread     ~$0.12  4 re-reads stopped, 18k tokens
  retry              2 repeated failures flagged
  total      ~$6.06  estimated saving

Before vs after install (7 days each, avoidable cost per session)
                            before     after  change
  Resume after a break       $1.42     $0.38    −73%
  Large tool outputs         $0.21     $0.12    −43%
  Avoidable, total           $1.70     $0.55    −68%
  Sessions                      61        58
```

<sub>Illustrative numbers. A held prompt that was sent again anyway counts as no saving; the
comparison also moves with how you worked each week, so read it next to the interventions.</sub>

**Doctor** also lowers Claude Code's idle-compaction threshold to 100k tokens (by default it only
compacts idle sessions above 200k) and writes agent rules for your top patterns (long shell output,
retry loops, re-reads) into a marked block of `~/.claude/CLAUDE.md` and, if you use Codex,
`~/.codex/AGENTS.md`.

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

## Supported agents

| Agent | Status |
|---|---|
| Claude Code (`~/.claude/projects`), incl. subagents | ✅ v0.1 |
| Codex CLI (`~/.codex/sessions`) | ✅ v0.3 (reported in tokens; add prices with `--pricing`) |
| Gemini CLI | planned ([#12](https://github.com/omerfarukkzl/tokleak/issues/12)) |

## Usage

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

## Privacy

tokleak only reads files on your machine and makes no network requests. Reports include file paths
and command lines from your sessions, so review them before sharing. Guard state, the log of what the guards
did and trimmed outputs (deleted after 7 days) stay in `~/.tokleak`. Settings and CLAUDE.md are changed only by `guard install` and
`doctor --apply`, with a backup first.

## Roadmap

See [docs/PLAN-v0.4.md](docs/PLAN-v0.4.md): next up are Codex guards (v0.7). Older ideas are in [docs/DESIGN.md](docs/DESIGN.md).

## Contributing

Issues and PRs welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Log formats change often; a report
with a (redacted or synthetic) transcript snippet that breaks parsing is very useful.

## License

[MIT](LICENSE)
