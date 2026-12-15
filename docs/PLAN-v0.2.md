# tokleak v0.2 plan

Goal: second agent (Codex CLI), three new detectors that use **exact** usage data, and a
pattern view that turns 2,000 findings into the 5 changes worth making.

Ordered by dependency; each task is one PR with its own tests.

> **Update:** tasks 1–3 shipped as **v0.2.0** so fixes reach users sooner. Tasks 4–5 (Codex adapter, `dead-tools` spike) move to v0.3. From here on, release every one or two features.

## 1. Pattern view (`--group`), no new data needed

Real-world run (589 sessions) produced 2,006 findings; the top 8 were the same two files
read over and over. Users need *patterns*, not rows.

- Group findings by normalized key: command head (`npm test`, `pytest`, `git diff`), file
  glob (`*_dump.md`, `package-lock.json`), MCP tool name.
- Terminal default shows top patterns with count, total $, sessions affected; `--flat` keeps the old list.
- **Done when:** the real run shows ≤10 pattern rows covering ≥80% of avoidable cost; unit tests for key normalization.
- **Result:** 2,022 findings → 253 patterns; top 10 cover 64%, top 30 cover 79%. The rest is genuinely different files and commands; merging them further would hide real differences, so the target was not forced.

## 2. `cache-miss` detector (exact data)

A large `cacheWrite` in the middle of a session while the previous request had a warm cache
means the prompt prefix changed (edited CLAUDE.md, toggled MCP servers, model switch, 5-min TTL expiry).

- Signal: request *n* with `cacheWrite ≥ 50%` of its total input and `cacheRead` drop vs *n‑1*.
- Classify cause where possible: model change, gap > 5 min (TTL), compaction (excluded), unknown.
- Waste: `cacheWrite × (writePrice − readPrice)` for the re-written part.
- **Done when:** synthetic tests for each cause; no findings right after compactions.
- **Result:** on 589 real sessions, $910 avoidable: breaks past the 1h cache lifetime $810 (306 rebuilds), model switches $70, prefix changes $30. Also fixed pricing of 1h cache writes (2× input), which raised estimated totals ~13%.

## 3. `retry-loop` detector

- Signal: ≥3 consecutive failing calls of the same tool with near-identical input
  (`is_error`, or Bash output ending in a non-zero exit pattern).
- Waste: all failed attempts after the first, plus their carry.
- Fix text names the command and suggests adding the working invocation to `AGENTS.md`/`CLAUDE.md`.
- **Done when:** tests for exact repeats, small variations, and interleaved successes (no finding).
- **Result:** waste is priced as the full requests that issued attempts 2..n (exact usage), not just the error output. Inputs must match (shell commands by head), and parallel calls in one request count as one attempt; without those rules different URLs or browser actions looked like retries. On 592 real sessions: 5 loops, ~$1.

## 4. Codex CLI adapter

Format verified on local `~/.codex/sessions/**/*.jsonl`:

| Need | Source entry |
|---|---|
| model | `turn_context.payload.model` |
| per-request usage | `event_msg` / `token_count` → `info.last_token_usage` (`input_tokens` includes cached; uncached = `input_tokens − cached_input_tokens`; `cache_write_input_tokens`, `output_tokens`) |
| tool calls | `response_item` `function_call` (JSON `arguments`) and `custom_tool_call` (`input` string), keyed by `call_id` |
| tool results | `function_call_output` / `custom_tool_call_output` (`output[].text`) |
| compaction | top-level `compacted` entry |

- Normalize tool names (`exec_command`/`shell` → `Bash`-like, `apply_patch` → edit) so `reread`/`retry-loop` work.
- `--agent claude|codex|all` (default all); discovery under `$CODEX_HOME` or `~/.codex/sessions`.
- Pricing: GPT model prices are not built in yet; report tokens, accept `--pricing`. Add a price table once verified from official sources.
- **Done when:** synthetic Codex fixture + tests; real local run parses all 4 sessions without errors.

## 5. `dead-tools` detector: spike first

Unused MCP tool definitions are re-sent on every request. Claude Code logs show `tool_addition`
/ `tool_removal` blocks but not always the full tool list, so feasibility is unproven.

- Spike (½ day): can we get the defined tool set + its size per session from logs alone?
- If yes: finding = defined-but-never-called servers × requests × estimated definition tokens.
- If no: document it and move to v0.3 with an opt-in `--mcp-config` input.

## 6. Release

- README: Codex section, new detectors, pattern view screenshot.
- `CHANGELOG` 0.2.0, GitHub release, npm publish (needs the maintainer's `NPM_TOKEN`).
- Open `good first issue`s for: Gemini CLI adapter, `--redact`, Windows path handling tests.

## Out of scope (v0.3)

HTML report, `tokleak ci --max-waste`, GitHub Action, config file.

## Risks

- Codex/Claude log formats are undocumented and change between versions → adapter tests on synthetic fixtures, tolerant parsing, `--debug` counter of skipped lines.
- `cache-miss` false positives from normal TTL expiry during human pauses → classify, and only count as avoidable when the cause is actionable.
