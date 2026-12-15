# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning: [SemVer](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-15

### Added
- Claude Code adapter (main sessions and subagents), streaming JSONL parser.
- Detectors: `carry`, `huge-output`, `reread`.
- Dedupe of history copied into resumed/forked sessions; no double counting between detectors.
- Terminal and JSON reports; `--all`, `--since`, `--session`, `--detectors`, `--pricing`.
- Library API: `discoverClaudeSessions`, `parseClaudeSession`, `analyze`.
