# tokleak: design (draft v0)

> Find out **why** your coding agent burned tokens, not just how many.

## Problem

Cost dashboards (agentsview, tokdash, agent-lens, CodeBurn) answer *how much* a session cost.
None answers *why*, or what to change. The biggest hidden cost is **context carry**: every
tool output stays in the context window and is re-billed (as cache reads) on every later turn.
A 20k-token log dumped at turn 5 of a 120-turn session costs ~2.3M input tokens over the session.

## Users

Developers using Claude Code, Codex CLI or Gemini CLI daily; teams paying API bills; agent
framework authors tuning their tools.

## v1 scope

```
npx tokleak                 # analyze recent sessions for the current repo
npx tokleak --all --since 7d
npx tokleak report --html   # shareable single-file HTML report
npx tokleak ci --max-waste 30%   # GitHub Action / CI gate for agent runs
```

### Inputs (adapters, read-only, local)

| Agent | Source | Status |
|---|---|---|
| Claude Code | `~/.claude/projects/*/*.jsonl` (per-message `usage` incl. cache read/write) | v1 |
| Codex CLI | `~/.codex/sessions/**/*.jsonl` (`token_count` events, tool calls) | v1 |
| Gemini CLI | `~/.gemini/tmp/*` | v1.1 |

All adapters normalize to one model: `Session → Turn[] → { usage, toolCalls[{name, input, outputTokens}] }`.

### Detectors (each produces findings with tokens + $ wasted and a concrete fix)

| ID | Detector | Signal | Suggested fix |
|---|---|---|---|
| `carry` | **Context carry cost** | output size × turns it stayed in context until compaction/end | truncate/`head`, write to file and grep |
| `reread` | Redundant reads | same file read again with no edit in between | keep notes, read ranges |
| `huge-output` | Oversized tool results | single result > N tokens (logs, `npm install`, lockfiles) | quiet flags, `--silent`, filters |
| `retry-loop` | Failure loops | same command/tool failing ≥3× in a row | fix env, add to AGENTS.md |
| `dead-tools` | Unused tool definitions | MCP/tools loaded every request but never called | disable servers per project |
| `cache-miss` | Cache breaks | large `cache_creation` spikes mid-session (prompt prefix changed) | stable system prompt, avoid editing CLAUDE.md mid-session |
| `compaction` | Context pressure | compactions / near-limit turns | split tasks, subagents |

### Output

- Terminal summary: total cost, waste %, top 5 findings with file/command names.
- `--json` for tooling; `--html` single self-contained file (no server) for sharing.
- Privacy: everything local, no network; `--redact` strips paths and command text from reports.

## Architecture

```
src/
  adapters/   claude.ts  codex.ts  (gemini.ts)   → NormalizedSession
  tokenize.ts  chars→tokens estimate when the log lacks per-output counts
  pricing.ts   model price table (overridable via config)
  detectors/   carry.ts reread.ts hugeOutput.ts retryLoop.ts deadTools.ts cacheMiss.ts compaction.ts
  report/      terminal.ts json.ts html.ts
  cli.ts
```

TypeScript, Node ≥ 20, zero network, streaming JSONL parser (sessions can be 100+ MB).
Tests use small synthetic fixtures per adapter; no real user logs committed.

## Milestones

1. **v0.1:** Claude Code adapter, `carry` + `reread` + `huge-output`, terminal report.
2. **v0.2:** Codex adapter, `retry-loop`, `dead-tools`, `cache-miss`, JSON output.
3. **v0.3:** HTML report, `--redact`, GitHub Action (`tokleak ci`).
4. **v1.0:** Gemini adapter, config file, docs site.

## Non-goals (v1)

Live proxying of API traffic, cloud dashboards, team accounts, editing agent config automatically.

## Risks

- Log formats are undocumented and change; mitigate with versioned adapters and fixture tests.
- Token estimates for tool outputs are approximate; report them as estimates, and use exact
  `usage` numbers for totals.
