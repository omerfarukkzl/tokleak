# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning: [SemVer](https://semver.org/).

## [Unreleased]

### Fixed
- Windows drive paths now shorten with either slash style. The reread detector matches reads and edits across both styles.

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

[Unreleased]: https://github.com/omerfarukkzl/tokleak/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/omerfarukkzl/tokleak/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/omerfarukkzl/tokleak/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/omerfarukkzl/tokleak/releases/tag/v0.1.0
