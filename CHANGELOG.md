# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning: [SemVer](https://semver.org/).

## [Unreleased]

## [0.8.0] - 2026-12-21

### Added
- `tokleak usage`: cost and tokens in the current 5-hour window and the last 7 days (Claude Code, all projects, subagents included), and how long the latest session's prompt cache stays warm. `--json` for UIs.
- `tokleak config get|set`: read or change guard thresholds and the new `plan` setting without editing the file; unknown keys and bad values are rejected.
- `tokleak guard status --json`.
- JSON outputs carry `"schema": 1`; the contract is documented in docs/JSON.md.
- macOS menu bar app (`apps/macos`): window cost and cache countdown in the menu bar; last 24 hours, top waste, guard savings and guard switches in the popover. Optional real plan limits read from Claude Code's sign-in, off by default.

### Changed
- `tokleak usage` caches per-file summaries in `~/.tokleak/cache/`, so repeated runs re-read only changed transcripts (about 11 s to 0.2 s on a week of real sessions).

## [0.7.0] - 2026-12-21

### Added
- `tokleak gain`: what each guard intervention saved (estimated from the session transcript; a held prompt that was sent again anyway counts as no saving), and avoidable cost per session before vs after the guards were installed, per waste class. `guard install` now records the install date; older installs fall back to the first backup set.

### Changed
- README: shorter, with a three-step overview and tables; guard details moved to docs/GUARDS.md and the full option reference to docs/USAGE.md.
- README: a hook run through `npx` takes about 0.8 s; install globally for about 0.1 s.

## [0.6.0] - 2026-12-18

### Added
- `--redact` flag to shorten paths to their last segment, strip command arguments, and replace session titles with short session IDs in both terminal and `--json` reports. Project folders are left out of the JSON report (#13, thanks @atom2558).

## [0.5.1] - 2026-12-17

### Fixed
- Windows drive paths now shorten with either slash style. The reread detector matches reads and edits across both styles (#17, thanks @atom2558).
- Drive letters match in either case (`c:\` and `C:/`), in the reread detector and the re-read guard (#20).

## [0.5.0] - 2026-12-16

### Added
- Output trim guard (`PostToolUse`): Bash and MCP results of 4k+ tokens are replaced by their head, tail and error lines; the full text is saved to `~/.tokleak/out/` (kept 7 days) and the agent gets the path. Output Claude Code already saved to a file is left alone.
- Re-read guard (`PreToolUse` on Read): an unchanged file (same range, 2k+ tokens) read earlier in the same context is denied once; the next read passes. Tracked per subagent and reset on compaction.
- Retry guard (`PostToolUseFailure`): after the third failure of the same command the agent is told to change approach.
- `guard status` shows what each guard did; `doctor` proposes updating guards installed by 0.4.

### Changed
- `guard install` adds five hook events (was two). Run it again after upgrading.

## [0.4.0] - 2026-12-16

### Added
- `tokleak guard install|uninstall|status`: the resume guard (Claude Code hooks). The first prompt after a session's prompt cache expired is held once with what it would cost to re-write the context; sending it again passes. Uses Claude Code's own resume cost when available, fails open, threshold in `~/.tokleak/config.json`.
- `tokleak hook <event>`: the entry point the hooks call.
- `tokleak statusline`: context size, cache time left (or the cost of the next prompt when cold), session cost and the last cache-miss cause.
- `tokleak doctor`: proposes setup changes for the waste found in the last 30 days (resume guard, idle-compaction threshold, status line, agent rules in CLAUDE.md / AGENTS.md); `--apply` makes them with backups, `--undo` restores.

## [0.3.0] - 2026-12-16

### Added
- Codex CLI adapter: reads `~/.codex/sessions` (or `$CODEX_HOME`), including shell commands run through the `exec` tool, exit codes and compactions. `--agent claude|codex|all` and `--codex-dir`; `--session` detects Codex rollouts.
- `cache-miss` also detects rebuilds on providers that report them as uncached input instead of cache writes.

### Changed
- Reports mixing priced and unpriced models keep USD totals for the priced sessions and show how many were unpriced (`totals.unpricedSessions`).

## [0.2.0] - 2026-12-15

### Added
- Pattern view: findings are grouped by the habit behind them (`Bash: npm test`, `Read: *_dump.md`); `--flat` keeps the per-finding list. JSON reports gain `patterns`.
- `cache-miss` detector: mid-session cache rebuilds caused by breaks longer than the cache lifetime, model switches, or prompt-prefix changes.
- `retry-loop` detector: the same call failing 3+ times in a row with nothing changed in between, priced as the extra requests it caused.

### Fixed
- 1-hour cache writes (used by Claude Code) are priced at 2× input instead of the 5-minute rate (1.25×), so totals were underestimated.

## [0.1.0] - 2026-12-15

### Added
- Claude Code adapter (main sessions and subagents), streaming JSONL parser.
- Detectors: `carry`, `huge-output`, `reread`.
- Dedupe of history copied into resumed/forked sessions; no double counting between detectors.
- Terminal and JSON reports; `--all`, `--since`, `--session`, `--detectors`, `--pricing`.
- Library API: `discoverClaudeSessions`, `parseClaudeSession`, `analyze`.

[Unreleased]: https://github.com/omerfarukkzl/tokleak/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/omerfarukkzl/tokleak/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/omerfarukkzl/tokleak/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/omerfarukkzl/tokleak/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/omerfarukkzl/tokleak/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/omerfarukkzl/tokleak/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/omerfarukkzl/tokleak/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/omerfarukkzl/tokleak/releases/tag/v0.1.0
