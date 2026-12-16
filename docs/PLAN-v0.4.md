# tokleak v0.4–v0.6 plan: from report to prevention

Status: draft, 2026-12-16. Research notes are summarized at the end.

## 1. Why change direction

v0.3 explains waste after the fact. People run it once, read it, and forget it. The waste only stops if something acts at the moment it happens: when a session resumes, when a huge tool output arrives, when the agent re-reads a file.

What the maintainer's own data says (Claude Code, last 30 days, 592 sessions, ~$6,170):

| Cause | Avoidable | Share | When it can be prevented |
|---|---:|---:|---|
| Resuming after a break (cache expired) | $818 | 76% | At the first prompt after the break |
| Model switch mid-session | $70 | 7% | At the switch |
| Large MCP/browser outputs carried in context | $61 | 6% | When the output arrives |
| Shell output carried in context | $46 | 4% | When the command runs |
| Re-reads / large file reads | $41 | 4% | When the read is requested |
| Prompt prefix changed | $30 | 3% | Mostly not preventable |

- Breaks behind the $818: median gap 18 h (p25 3 h, p75 64 h). The context at resume is 216k tokens at the median and 513k at p90. These are "continue yesterday's session" moments, not coffee breaks.
- Sessions with a break-rebuild per half month: 7 → 16 → 17 → 29 → 40. The problem is growing, on Claude Code 2.1.337–2.1.347.

**Conclusion:** for this user, a shell-output compressor (the most popular kind of tool) would save at most ~4%. A resume guard targets 76%. Users differ, which is the point: tokleak should measure first, then turn on the fixes that matter for that user.

## 2. Positioning

> **tokleak finds which kind of waste your sessions actually have, turns on only the fixes that address it, and shows in dollars whether they worked.**

Measure → prescribe → guard → verify. Claude Code and Codex. MIT, zero telemetry, no proxy, `npx`, local files only.

### Landscape (checked 2026-12-16)

| Tool | Stars | What it does | Gap tokleak can fill |
|---|---:|---|---|
| ccusage | 19.9k | Cost totals from logs, ~20 agents | Says how much, not why or what to change |
| ccstatusline, Usage Monitor, CodexBar | 8–24k | Live numbers / limits | Shows numbers; does not act |
| RTK | 90k | Rewrites shell commands, compresses output | Shell output only; savings are self-estimated (bytes/4) |
| context-mode | 41k | MCP + hooks route big output to a search index | ELv2 licence, paid gateway; output size only |
| Caveman | 127k | Terse output, proxy, CLAUDE.md compression | Telemetry on by default; output side |
| **Token Optimizer** | 3.3k | Transcripts + hooks for Claude Code and Codex: delta re-reads, output compression, loop detection, statusline, keep-warm | **Closest competitor.** Source-available licence. Not verified whether it warns before an expired-cache prompt |

What none of them does well:
1. Session timing: warning *before* an expired-cache resume or a model switch, with the cost in dollars.
2. Independent verification: "your waste before/after installing X", measured from transcripts, not self-reported.
3. Diagnosis → targeted fix: "60% of your waste is cache rebuilds; RTK would barely help you."
4. A clean MIT/zero-telemetry option.

### Native features to build on, not duplicate

Claude Code now exposes (per code.claude.com docs, 2026-12-16):
- On `SessionStart` with `source: resume`: `seconds_since_last_response`, `context_tokens`, `prompt_cache_likely_expired`, `estimated_cache_write_usd`.
- In the statusline input: `prompt_cache.{ttl, expires_at, warm, last_miss_cause, recache_tokens_if_cold, …}`, `context_window.*`, `cost.total_cost_usd`.
- Settings: `idleCompaction` (compacts a conversation you stepped away from; v2.1.290+), `promptCacheTtl`, `autoCompactWindow`.

So the data exists natively. The gap is *acting on it at the right moment and measuring the result*. If `idleCompaction` already solves the resume problem when turned on, tokleak's job becomes: detect that it is off, turn it on with consent, and prove the drop. That is still valuable and much less code.

## 2b. Spike results (2026-12-16)

| Question | Answer | How checked |
|---|---|---|
| Does native `idleCompaction` already prevent the resume rebuilds? | **No, mostly.** It is on by default but needs context ≥200k, ~1 h idle *with the computer awake*, an open interactive session, and the 1 h TTL. In 30 days it fired **3 times**; 161 break rebuilds had ≥200k context ($635), 110 of them after gaps ≥8 h (laptop likely asleep). The 149 rebuilds under 200k ($183) are never eligible. | settings-reference docs; "Compacted while idle" notices and `compactMetadata.trigger` counts in transcripts; break findings split by context size |
| Do `SessionStart` resume fields arrive? | **Yes.** Live `claude -p --resume` (2.1.340): `source: "resume"`, `seconds_since_last_response`, `context_tokens: 56091`, `prompt_cache_likely_expired`, `estimated_cache_write_usd: 0.4487` (= 56,091 × $8/M, the 1 h write rate for Opus 5.5) | Hook dumping stdin |
| Does a `UserPromptSubmit` block stop the request and show the reason? | **Yes.** `num_turns: 0`, no API usage; result text is "UserPromptSubmit operation blocked by hook:\n<reason>\n\nOriginal prompt: …". The docs say the reason is shown to the user in the interactive UI. | Live `claude -p`; docs |
| Is the prompt restored to the input box after a block? | Not documented. The block message repeats the original prompt, so the user can copy it. Check interactively during dogfood. | Docs |
| Can a model switch be warned about? | `PreModelSwitch` can block (exit 2, stderr shown to the user); input `from_model`, `to_model`. JSON fields not documented. | Docs |

Decision: build G1 as planned. Use the native `SessionStart` resume fields when present (exact cost from Claude Code itself), fall back to reading the transcript tail for sessions resumed inside the same process. Block once per expiry, threshold `estimated_cache_write_usd ≥ $1` (configurable), message with seconds since last response, tokens and cost. `doctor` also reports that idle compaction covered 3 of 310 rebuilds and suggests lowering `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` to 100000.

## 3. Components

### 3.1 `tokleak doctor` — prescribe (v0.4)

Runs the existing analysis, then maps the top patterns to concrete changes and shows each as a diff with the expected saving.

| If the report shows | doctor proposes |
|---|---|
| Break rebuilds | Enable `idleCompaction` (if off); install the resume guard (3.2 G1) |
| Model switches | Rule: pick the model at session start; optional switch guard (G2) |
| Large MCP/WebFetch outputs | Output trim guard (G3); per-tool rules ("ask for fewer fields") |
| Shell output carry | Command rules in CLAUDE.md/AGENTS.md (`--silent`, `| tail`); mention RTK if this share is high |
| Retry loops | Add the working command to CLAUDE.md/AGENTS.md |
| Codex sessions | `tool_output_token_limit`, `model_auto_compact_token_limit` in `~/.codex/config.toml` |

Rules:
- Never writes without `--apply` plus a confirmation, and always backs up the file first.
- Writes only between `<!-- tokleak:begin -->` / `<!-- tokleak:end -->` markers in CLAUDE.md/AGENTS.md, so the block can be updated or removed cleanly.
- `tokleak doctor --undo` restores the backups.

### 3.2 `tokleak guard` — prevent (v0.4: G1; v0.5: G2–G5)

Installed as hooks with `tokleak guard install [--project|--user] [--agent claude|codex]`, which writes the hooks config (or ships as a Claude Code plugin with `hooks/hooks.json`). One small CLI entry, `tokleak hook <event>`, reads the hook JSON on stdin and writes the decision on stdout.

| Guard | Event | Action | Agents |
|---|---|---|---|
| **G1 resume** | `UserPromptSubmit` (state taken from `SessionStart` resume fields or the transcript) | First prompt after the cache expired with context > 100k tokens: block once, with "Cache expired 18 h ago; this prompt re-writes 216k tokens (~$4.30). Run /compact first, or send again to continue." Next send passes. | Claude Code; Codex (UserPromptSubmit block, TTL from config/default) |
| G2 model switch | `PreModelSwitch` | Warn with the cost of dropping the warm cache | Claude Code (capability to be verified) |
| G3 output trim | `PostToolUse` | Output > N tokens (default 8k): keep head and tail, save the full text to `~/.tokleak/out/<id>.txt`, tell the model the path and how to grep it. Covers MCP and WebFetch, which RTK does not. | Claude Code (`updatedToolOutput`); Codex (`decision: block` replaces the output) |
| G4 re-read | `PreToolUse` on Read | Same file, unchanged (mtime + size), read earlier in this session and not compacted since: deny with "unchanged since turn N". Reset on compaction. | Claude Code |
| G5 retry loop | `PostToolUse` failures | Third failure of the same command key: add context "this failed 3 times; change approach or ask the user". | Both |

Safety rules for every guard:
- **Fail open:** on any error or timeout (2 s budget) the hook exits 0 with no decision.
- Each guard is opt-in per guard, with thresholds in `~/.tokleak/config.json`.
- Every intervention is appended to `~/.tokleak/events.jsonl` (local only), which feeds verification.
- No command rewriting in v0.4–v0.5. Pipe rewriting hides exit codes (`cmd | tail` returns tail's status) and overlaps with RTK.

### 3.3 `tokleak statusline` — see it live (v0.4, Claude Code)

`statusLine.command = "npx tokleak statusline"` (or wrap an existing statusline). Shows context size, minutes until the cache expires, session cost and the last miss cause, from the native statusline JSON. It needs no API calls and no transcript parsing.

```
ctx 214k · cache 38m · $3.10 · last miss: model switch
```

Codex has no command-backed status line (open issue openai/codex#9756), so this is Claude Code only.

### 3.4 `tokleak gain` — verify (v0.6)

- Compares the windows before and after the guard install date, per waste class, normalized per session and per 1M tokens.
- Lists guard interventions from `events.jsonl` with the estimated saving of each: G1 "rewrite avoided", G3 "tokens kept out of context × remaining requests".
- Works with other tools installed too (RTK, context-mode): it measures outcomes from transcripts, not anyone's own counters.

## 4. Milestones

### v0.4 — resume guard, statusline, doctor (target: 2 weeks)
1. **Spike (day 1–2), answer before building:**
   - What does `idleCompaction` do by default, and why are break rebuilds still rising on 2.1.345 with it unset? Test: enable it, leave a session idle, resume, read the usage.
   - Is the `UserPromptSubmit` block `reason` shown to the user, and is the prompt kept for re-sending?
   - Do the resume fields (`prompt_cache_likely_expired`, `estimated_cache_write_usd`) arrive in the desktop app and the CLI?
2. `tokleak hook` dispatcher + G1, state in `~/.tokleak/state/<session>.json`.
3. `tokleak guard install/uninstall/status` for Claude Code (user and project scope).
4. `tokleak statusline`.
5. `tokleak doctor` (settings + rules), with `--apply` and `--undo`.
6. Tests: hook I/O fixtures for each event; fail-open tests (bad JSON, timeout, missing transcript); install/uninstall round-trip on a temp HOME.

Acceptance: on the maintainer's machine for 1 week, break-rebuild cost per session drops ≥50% against the prior 30 days (measured by tokleak itself), with no blocked prompts besides the intended one-time warnings.

### v0.5 — output, re-read, retry guards (Claude Code)
G3, G4, G5, plus `events.jsonl`. Acceptance: the G3 trim never drops an error line (keeps head, tail and lines matching `error|fail|exception`); the dogfood shows no task that failed because of a trim (the full text stays retrievable).

Shipped in 0.5.0. Findings from building it against Claude Code:
- `updatedToolOutput` replaces built-in tool output too, but only when the value has the tool's own shape (`{stdout, stderr, interrupted, isImage}` for Bash); a plain string is ignored.
- Claude Code already moves Bash output above ~30k characters to a file with a 2 KB preview (`persistedOutputPath` in `tool_response`). G3 skips those and covers 4k tokens to 30k characters, plus MCP.
- Claude Code does not deduplicate unchanged re-reads, so G4 is useful. Because older tool results can be cleared from context, G4 denies once per read and lets the next identical read through.
- `PostToolUseFailure` carries the error text and accepts `additionalContext`, which G5 uses.
- State for G4/G5 is one small file per key, so hooks for parallel tool calls do not overwrite each other. A hook run takes about 0.1 s.

### v0.6 — Codex parity + verification
- Codex guards via `~/.codex/hooks.json`, honoring the trust flow (`/hooks`).
- `tokleak gain`.
- Also: built-in GPT prices if they can be verified, and the README rewritten around "measure → prescribe → guard → verify".

## 5. Risks

| Risk | Mitigation |
|---|---|
| Native Claude Code features make G1 redundant | Good outcome: doctor turns them on and `gain` proves it; tokleak stays the measurer/prescriber |
| Hook API changes (fast-moving versions) | Fail open; version-gate features; contract tests on recorded hook payloads |
| Guards hurt task quality (trimmed output, denied re-reads) | Conservative defaults, per-guard opt-in, full text always saved, reset on compaction |
| Blocking a prompt annoys users | Block once per resume, only above a cost threshold (default $1), show the exact cost, one-step override |
| Token Optimizer already covers much of this | Differentiate on MIT/zero telemetry, diagnosis-first, independent verification, resume-cost UX; do not race on feature count |
| Codex hooks need trust approval | Document clearly; `guard status` shows whether hooks are trusted and running |

## 6. Success measures for the Codex for OSS application
- Maintainer dogfood numbers: before/after, from `tokleak gain`.
- External: npm weekly downloads, GitHub stars, issues/PRs from people other than the maintainer.
- Launch post around one concrete claim: "76% of my avoidable spend was resuming old sessions; this one-time warning cut it by X%."

## 7. Research sources
- Claude Code hooks, statusline, settings, plugins, prompt caching: code.claude.com/docs/en/{hooks,statusline,settings,plugins,prompt-caching}.md
- Codex hooks, config, AGENTS.md: learn.chatgpt.com/docs/{hooks,config-file/config-reference,agent-configuration/agents-md}; status line request: github.com/openai/codex/issues/9756
- OpenAI prompt caching: developers.openai.com/api/docs/guides/prompt-caching
- Competitors: github.com/{ccusage/ccusage, rtk-ai/rtk, mksglu/context-mode, JuliusBrussee/caveman, alexgreensh/token-optimizer, sirmalloc/ccstatusline, Maciek-roboblog/Claude-Code-Usage-Monitor, steipete/CodexBar}
- Unverified items are listed in the spike (v0.4 step 1) and in the competitor table.
