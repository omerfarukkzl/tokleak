# tokleak for macOS: menu bar app (design)

Status: awaiting owner approval · 2026-12-21

## Why

tokleak today is a CLI. You run `npx tokleak`, read a report, and forget it until
next week. The waste it finds happens *while* you work: a prompt sent after the
cache expired, a session dragging a huge context, a guard that just fired. A menu
bar app keeps that in view all day and makes the guards something you can see and
switch, not a JSON file you edit.

It also answers the question every Claude Code user has: "how much of my plan
limit is left?", and puts tokleak's own angle next to it: how much of that use
was avoidable.

## Goals

1. Glanceable: one menu bar item that shows how full the current 5-hour window is
   and how long the active session's prompt cache stays warm.
2. One click deeper: a popover with today's spend, avoidable share, top waste
   patterns, what the guards saved (`gain`), and the plan limits.
3. Manage guards without editing files: enable/disable each guard, change its
   threshold, install/uninstall the hooks.
4. Keep the CLI the single source of truth, so a Windows or Linux tray app can be
   built by someone else against the same JSON.

## Non-goals

- Windows/Linux UI (the JSON contract makes it possible; we don't build it).
- Codex limits from an official source (Codex logs on this machine carry no
  rate-limit data; Codex stays estimate-only).
- Charts and history browsing beyond 7 days (the full report covers that).
- Mac App Store distribution, auto-update, a paid tier.

## Anti-goals (would make it a failure even if it works)

- Sending anything off the machine without the user turning it on.
- Touching credentials by default, or writing/refreshing them ever.
- A second analysis engine in Swift that drifts from the CLI's numbers.
- A busy menu bar item: more than ~8 characters of text.

## Constraints

- macOS 13+ (`MenuBarExtra`). Built with Xcode / Swift 6 on the owner's machine.
- Node 22+ and tokleak must be installed; the app finds `tokleak` on PATH or
  falls back to `npx -y tokleak@<pinned>` (slow: ~0.8 s per call).
- tokleak's promise "everything runs locally" stays true by default; it changes
  only for users who opt in to live limits (see below), and the README says so.
- Owner's rule: every public action (release, publish) is approved by the owner.

## Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| **Native SwiftUI `MenuBarExtra` that shells out to the CLI** | Small, native, low memory; Mac only; needs Node | **Chosen** |
| Local web panel (`tokleak ui` on localhost) | Cross-platform, zero install; not in the menu bar, easy to forget | Rejected by owner: wants a menu bar app |
| Tauri/Electron tray app | One codebase for Mac+Windows; heavy (Electron) or needs Rust toolchain (Tauri, none on this machine) | Rejected: weight and toolchain |
| Rewrite analysis in Swift | No Node dependency; two engines that drift | Rejected (anti-goal) |

## Plan limits: decided

Owner chose **real limits (option B), opt-in**:

- **Off by default.** Settings → "Show real plan limits". Until it is on, the app
  shows a *local estimate* labeled "estimate".
- **Local estimate (default):** from transcripts, tokens used in the current
  5-hour window (window starts at the first message after the previous window
  ended, ccusage-style) and in the last 7 days. The user picks a plan (Pro, Max
  5x, Max 20x) to turn usage into a rough percentage; plan budgets are
  configurable numbers because Anthropic does not publish exact limits.
- **Real limits (opt-in):** the app reads Claude Code's existing OAuth access
  token from the macOS Keychain (read-only; never stored, logged, refreshed or
  written) and calls the same usage endpoint Claude Code uses, returning
  5-hour and weekly utilization and reset times. Polled at most every 5 minutes,
  and only while the popover or menu bar item is visible.
- If the call fails (no token, expired, endpoint changed), the app falls back to
  the estimate and shows why in one line. It never prompts for a password or
  asks the user to paste a token.
- The endpoint is undocumented: this lives in one Swift file behind one
  protocol so it is easy to fix or remove.

## Design

### Shape

```
apps/macos/TokleakBar/          Xcode project (SwiftUI, macOS 13+)
  CLI.swift                     run tokleak, decode JSON, timeouts
  Models.swift                  Codable mirrors of the CLI JSON
  LimitsSource.swift            protocol + LocalEstimate + LiveClaudeLimits (opt-in)
  MenuBarLabel.swift            the text/icon in the bar
  Popover/…                     today, patterns, gain, guards, limits, settings
src/usage.ts                    new CLI command (below)
```

### Menu bar item

Live limits off (default, owner decided): `$12 · 3m` = cost of the current
5-hour window · prompt cache time left in the most recent active session. A
precise number, no guessed plan budget. Live limits on: `62% · 3m` (real 5-hour
utilization). The cache part follows that session's TTL (5m or 1h, detected
the way `src/guard/tail.ts` does today): shown while the cache is warm, hidden
once it has expired, orange in the last 20% of the TTL (1 min of 5m, 12 min of
1h). "est" suffix not shown in the bar (space); the popover labels it.

### Popover

```
┌ tokleak ─────────────────────────── ⚙ ┐
│ Plan limits (estimate)                 │
│ 5h  ███████░░░ 62%   resets 14:20      │
│ 7d  ███░░░░░░░ 31%   resets Mon        │
│ Today  $41.20 · avoidable $9.80 (24%)  │
│ Top waste                              │
│  Resumed after a break      $6.10      │
│  Large context carried      $2.40      │
│  Huge tool output           $1.30      │
│ Guards saved (30d)  $112 · 48 actions  │
│ Guards  Resume ● Trim ● Reread ● Retry ●│
│ [Open full report]                     │
└────────────────────────────────────────┘
```

### CLI contract (JSON, versioned)

Existing: `tokleak --json --since 24h` (report), `tokleak gain --json`.

New, all with `--json` and a top-level `"schema": 1`:

- `tokleak usage --json`: current 5-hour window (start, end, tokens, cost),
  last-7-days totals, and the most recent active Claude Code session (id,
  last message time, cache TTL left in seconds, context tokens). Estimate only;
  the live limits call lives in the app, not the CLI, so the CLI keeps its
  "sends nothing" promise unconditionally.
- `tokleak guard status --json`: installed hooks per scope, status line, and the
  effective config.
- `tokleak config get --json` / `tokleak config set guards.trim.minTokens 6000`:
  the app never writes `~/.tokleak/config.json` itself.

These are documented in `docs/JSON.md` so another UI can use them.

### Refresh

- Menu bar label: `usage --json` every 30 s (cheap: reads the tail of recent
  transcripts). Cache countdown ticks locally between refreshes.
- Popover open: report (24h) and `gain` once, cached 5 min.
- Calls that exceed 10 s are cancelled; the last good value stays, greyed.

### Guards panel

Toggle = `config set guards.<id>.enabled`. Threshold fields per guard. If hooks
are not installed: one button, "Install guards" = `guard install --statusline`,
with the same backup/undo as the CLI. Changes apply to new Claude Code sessions;
the panel says so.

### Distribution

Unsigned `.app` zipped and attached to GitHub Releases (`tokleak-macos-x.y.z.zip`),
built by the owner locally at first; first launch needs right-click → Open.
Signing/notarization later if people use it.

## Decisions after the builder check (my calls, owner can override)

- **Scope of `usage`:** Claude Code only, all projects under the Claude config
  dir, subagent transcripts included (they spend the same plan). Codex is not in
  the limits view.
- **Cache field:** `usage` returns `ttl` (`"5m"|"1h"`), `lastResponseAt` and
  `expiresAt` for the latest session, so the app's countdown needs no guessing.
- **Plan setting** lives in tokleak's config: `tokleak config set plan max5x`
  (new key `plan`; values `pro`, `max5x`, `max20x`, `custom` + `planBudget`).
- **CLI work is part of this plan,** with tests: `usage`, `guard status --json`,
  `config get/set` (whitelisted keys, type-checked, clamped; unknown key is an
  error, not silently dropped), and `docs/JSON.md`.
- **`"schema": 1`** is added to the new outputs and, additively, to the existing
  report and `gain` JSON (no field removed or renamed).
- **Finding Node and tokleak:** resolve PATH once by running the user's login
  shell (`$SHELL -lc 'command -v tokleak node npx'`), cache it, and offer a
  "tokleak path" override in Settings. `npx` fallback is pinned to the app's own
  version, which equals the npm version it was released with.
- **Guards panel:** user scope only (`~/.claude/settings.json`); the four guards
  map 1:1 to `guards.resume|trim|reread|retry` in the config.
- **Polling:** every 30 s; paused while the screen is asleep or locked.
- **Release:** `apps/macos/build.sh` builds and zips locally; no CI for the app
  yet. Zip version tracks the npm version.

## Left to the builder

- Exact Keychain item name and usage endpoint shape: confirm on a real machine
  before writing `LiveClaudeLimits`; if it can't be confirmed, ship estimate-only.
- Default plan budgets for the estimate (start with community figures; mark them
  as rough in the UI).
- Icon, colors, empty and error states.
- Whether `usage` needs an index to stay fast with thousands of transcripts.

## Open for the owner

Nothing open. Bar headline with live limits off: window cost (owner, 2026-12-21).
