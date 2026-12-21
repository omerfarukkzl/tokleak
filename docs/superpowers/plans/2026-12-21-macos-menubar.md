# tokleak macOS Menu Bar App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A macOS menu bar app that shows the current 5-hour window's cost and the prompt cache time left, with a popover for waste, guard savings, plan limits and guard settings, fed by new JSON commands in the tokleak CLI.

**Architecture:** Part A adds JSON commands to the TypeScript CLI (`usage`, `config get/set`, `guard status --json`) and is shippable alone as tokleak 0.8.0. Part B is a SwiftUI `MenuBarExtra` app in `apps/macos/` that only runs the CLI and decodes its JSON; the one exception is the opt-in live-limits call, which lives in the app so the CLI never sends data.

**Tech Stack:** TypeScript strict, tsup, vitest (CLI). Swift 6, SwiftUI, Swift Package Manager, XCTest, macOS 13+ (app).

**Spec:** `docs/superpowers/specs/2026-12-21-macos-menubar-design.md`

## Global Constraints

- macOS 13+ (`MenuBarExtra`); Node 22+ for the CLI.
- The CLI never sends data anywhere, in every mode. Only the app's opt-in live-limits source makes a network call.
- Live limits are **off by default**; the Keychain token is read-only and never stored, logged, refreshed or written; poll at most every 5 minutes.
- Menu bar text at most ~8 characters: live off `$12 · 3m`, live on `62% · 3m`.
- Cache part follows the session TTL (`5m`/`1h`): hidden once expired, orange in the last 20% of the TTL.
- The app never writes `~/.tokleak/config.json` itself; it calls `tokleak config set`.
- Every new JSON output carries `"schema": 1`; existing report and `gain` JSON get it added, no field removed or renamed.
- `usage` scope: Claude Code only, all projects, subagent transcripts included.
- Guards panel: user scope only; guards map 1:1 to `guards.resume|trim|reread|retry`.
- Commits: no `Co-Authored-By` line. No push, release or publish without the owner's approval.

## Review Focus

1. **Fresh machine, no transcripts:** `usage --json` returns `window: null, latest: null` with exit 0; the bar shows `—`. Tests in Task A2 and B1.
2. **tokleak or Node not found from a Finder-launched app:** the popover shows "tokleak not found" with the path setting, no crash, no busy loop. Test in Task B2.
3. **Malformed or huge transcript lines:** `usage` skips bad lines and still answers. Test in Task A2.
4. **Cache at or past expiry, and 1h sessions:** never a negative or `0m` countdown; a 1h session 40 minutes idle still shows `20m`. Tests in Task A2 and B1.
5. **Live limits fail (no token, 401, changed JSON):** fall back to the estimate with a one-line reason; the token never appears in logs or errors. Test in Task B4.

---

## Part A: CLI (ships as tokleak 0.8.0)

### Task 1 (A1): `tokleak config get/set` and the plan setting

**Files:**
- Modify: `src/guard/store.ts` (Config gets `plan`; `loadConfig` reads it)
- Create: `src/config.ts`
- Modify: `src/commands.ts` (add `config` to `SUBCOMMANDS`, `configCmd`)
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:
  - `interface PlanConfig { id: 'none' | 'pro' | 'max5x' | 'max20x' | 'custom'; budgetUsd: number }` with default `{ id: 'none', budgetUsd: 0 }`, added as `Config.plan`.
  - `CONFIG_KEYS: string[]`: every `guards.<guard>.<field>` from `DEFAULT_CONFIG`, plus `plan.id` and `plan.budgetUsd`.
  - `setConfigValue(config: Config, key: string, raw: string): Config` (pure; throws `Error` with message `Unknown config key: <key>` or `Invalid value for <key>: <raw>`).
  - CLI: `tokleak config get --json` prints `{ schema: 1, version, config }`; `tokleak config set <key> <value>` writes through `saveConfig` and prints the new value.

- [ ] **Step 1: Write the failing tests** in `test/config.test.ts`:
  - `setConfigValue(DEFAULT_CONFIG, 'guards.trim.minTokens', '6000').guards.trim.minTokens === 6000`
  - `'guards.resume.enabled', 'false'` → `false`; `'true'` → `true`; `'yes'` throws `Invalid value`
  - `'guards.trim.minTokens', '-5'` throws `Invalid value` (numbers must be ≥ 0; `retry.failures` ≥ 1)
  - `'guards.trim.colour', '1'` throws `Unknown config key: guards.trim.colour`
  - `'plan.id', 'max5x'` sets it; `'plan.id', 'enterprise'` throws
  - `loadConfig` on a file without `plan` returns `plan: { id: 'none', budgetUsd: 0 }`
  - CLI: with `TOKLEAK_HOME` set to a temp dir, `config set guards.retry.failures 4` then `config get --json` has `config.guards.retry.failures === 4` and `schema === 1`
- [ ] **Step 2: Run** `npx vitest run test/config.test.ts` → FAIL (module not found).
- [ ] **Step 3: Implement** `PlanConfig` and `loadConfig` change in `store.ts`; `CONFIG_KEYS` and `setConfigValue` in `src/config.ts` (type from the default value: boolean accepts only `true|false`, number via `Number()` and finite check, `plan.id` from the union); `configCmd` in `commands.ts` using the existing `parseArgs` pattern there.
- [ ] **Step 4: Run** `npx vitest run` → all pass (111 + new).
- [ ] **Step 5: Commit** `feat: add tokleak config get/set`

### Task 2 (A2): usage core (5-hour window, week, latest session)

**Files:**
- Create: `src/usage.ts`
- Test: `test/usage.test.ts`

**Interfaces:**
- Consumes: `Session`, `Usage`, `addUsage`, `emptyUsage` (`src/model.ts`); `PriceBook.cost` (`src/pricing.ts`); `SessionTail` (`src/guard/tail.ts`).
- Produces:
  - `interface UsagePoint { at: number; model: string; usage: Usage }`
  - `currentWindow(points: UsagePoint[], now: number): { start: number; end: number } | null`
  - `interface UsageReport { schema: 1; now: string; window: { start: string; end: string; tokens: Usage; costUsd: number; requests: number } | null; week: { start: string; tokens: Usage; costUsd: number; requests: number }; latest: { sessionId: string; project?: string; lastResponseAt: string; ttl: '5m' | '1h'; expiresAt: string; cacheSecondsLeft: number; contextTokens: number } | null; plan: { id: PlanConfig['id']; budgetUsd: number; windowPercent: number | null } }`
  - `buildUsage(sessions: Session[], latest: { session: Session; tail: SessionTail } | null, plan: PlanConfig, now: number, prices?: PriceBook): UsageReport`

Window rule (ccusage-style, my call from the spec): sort points by time; a window starts at the first point floored to the UTC hour and lasts 5 h; the next window starts at the first point at or after the previous end, floored to the hour. `currentWindow` returns the window containing `now`, or `null` if the last window ended before `now`. Week = points in `[now - 7 d, now]`. `windowPercent = budgetUsd > 0 ? round(costUsd / budgetUsd * 100) : null`. Plan presets (`pro`, `max5x`, `max20x`) carry no built-in budget: Anthropic publishes none, so the percentage appears only once the user enters a budget (my call; the bar shows cost anyway). `cacheSecondsLeft = max(0, ttlSeconds - (now - lastResponseAt))`.

- [ ] **Step 1: Write the failing tests** (build sessions like `test/gain.test.ts` does):
  - points at 09:10 and 11:00, now 12:00 → window `09:00–14:00`, `requests === 2`
  - points at 09:10 and 14:30, now 15:00 → window `14:00–19:00` (second window)
  - last point 09:10, now 15:00 → `window === null`
  - no sessions → `window === null`, `latest === null`, `week.requests === 0`
  - `costUsd` equals the sum of `PriceBook.cost` per point
  - latest with `ttl: '1h'`, last response 40 min before now → `cacheSecondsLeft === 1200`; with `ttl: '5m'`, 6 min before → `0`
  - `plan { id: 'custom', budgetUsd: 50 }` and cost 31 → `windowPercent === 62`; `budgetUsd: 0` → `null`
  - a session with a request missing `timestamp` is skipped, not thrown on
- [ ] **Step 2: Run** `npx vitest run test/usage.test.ts` → FAIL.
- [ ] **Step 3: Implement** `currentWindow` and `buildUsage` in `src/usage.ts` (pure, no file I/O).
- [ ] **Step 4: Run** `npx vitest run` → all pass.
- [ ] **Step 5: Commit** `feat: compute 5-hour window usage`

### Task 3 (A3): `usage --json`, `guard status --json`, schema field, docs

**Files:**
- Modify: `src/commands.ts` (`usage` subcommand; `--json` on `guard status`)
- Modify: `src/cli.ts:124` and `src/commands.ts:264` (add `schema: 1`)
- Create: `docs/JSON.md`
- Modify: `README.md` (Privacy section; commands list), `CHANGELOG.md` (Unreleased)
- Test: `test/cli.test.ts`

**Interfaces:**
- Consumes: `buildUsage` (A2), `loadConfig` with `plan` (A1), `discoverClaudeSessions`, `parseClaudeSession`, `readSessionTail`, `guardStatus`, `settingsPath`.
- Produces (the app decodes exactly these):
  - `tokleak usage --json [--claude-dir <dir>]` → `{ version, ...UsageReport }`. Loads Claude sessions modified in the last 7 days (subagents included); `latest` = newest main-session file by mtime with a non-undefined `readSessionTail`.
  - `tokleak guard status --json` → `{ schema: 1, version, user: GuardStatus, config: Config, interventions: number }` (user scope only).
  - Report and `gain` JSON gain a top-level `schema: 1`.

- [ ] **Step 1: Write the failing tests** in `test/cli.test.ts` using `test/helpers/claudeLog.ts` to write a transcript into a temp `--claude-dir`:
  - `usage --json` with one transcript 10 min old → `schema === 1`, `window !== null`, `latest.ttl` is `'5m'` or `'1h'`
  - `usage --json` on an empty claude dir → exit 0, `window === null`, `latest === null`
  - a transcript with a garbage line in the middle → exit 0, `window.requests` counts the valid lines
  - `guard status --json` → has `user.hooks` array and `config.guards.trim`
  - `--json` report and `gain --json` both have `schema === 1`
- [ ] **Step 2: Run** `npx vitest run test/cli.test.ts` → FAIL.
- [ ] **Step 3: Implement** `usageCmd` and the `guard status --json` branch in `commands.ts`; add `schema: 1` to the two existing outputs.
- [ ] **Step 4: Write `docs/JSON.md`:** one section per command (`usage`, `config get`, `guard status`, `gain`, report) with field names and types, the `schema` rule (bumped only on breaking change), and a note that a Windows/Linux tray app can use the same contract. README Privacy: "The CLI never sends data anywhere. The macOS app sends one request to Anthropic only if you turn on live plan limits." CHANGELOG Unreleased → Added: `usage`, `config`, `guard status --json`, `schema` field.
- [ ] **Step 5: Run** `npm run build && npx vitest run && node dist/cli.js usage --json | head -20` → tests pass, JSON prints.
- [ ] **Step 6: Commit** `feat: add usage and guard status JSON for UIs`

> Checkpoint: Part A is a complete release (0.8.0) on its own. Ask the owner before releasing.

---

## Part B: macOS app (`apps/macos/`)

Built as a Swift package (my call: buildable with `swift build`/`swift test` and openable in Xcode, no `.xcodeproj` to hand-edit). `build.sh` wraps the executable into a `.app`.

### Task 4 (B1): package, JSON models, menu bar label

**Files:**
- Create: `apps/macos/Package.swift` (targets `TokleakBarCore` library, `TokleakBar` executable, `TokleakBarCoreTests`)
- Create: `apps/macos/Sources/TokleakBarCore/Models.swift`, `Label.swift`
- Create: `apps/macos/Tests/TokleakBarCoreTests/ModelsTests.swift`, `LabelTests.swift`, `Fixtures/usage.json`, `usage-empty.json`, `guard-status.json`, `gain.json`, `report.json` (copied from real `node dist/cli.js … --json` output on the fixture data)

**Interfaces:**
- Consumes: JSON shapes from Task A3 / `docs/JSON.md`.
- Produces:
  - `struct UsageReport: Decodable` (and nested `Window`, `Latest`, `Plan`, `Tokens`), `struct GuardStatusReport`, `struct GainReport`, `struct WasteReport` (only fields the popover shows: today's cost, avoidable, top 3 patterns).
  - `struct LiveLimits { fiveHourPercent: Int; weeklyPercent: Int; fiveHourResetsAt: Date; weeklyResetsAt: Date }`
  - `enum CacheTint { normal, warning }`
  - `func menuBarLabel(usage: UsageReport?, live: LiveLimits?, now: Date) -> (text: String, tint: CacheTint)`

Label rules: no usage or `window == nil` and no live → `"—"`; live present → `"\(fiveHourPercent)% · …"`, else `"$\(Int(costUsd.rounded())) · …"`; cache part `"\(ceil(left/60))m"` only when `left > 0` where `left = expiresAt - now`; tint `.warning` when `left <= 0.2 * ttlSeconds`; no cache part → no `" · "`.

- [ ] **Step 1: Write the failing tests:** each fixture decodes; `menuBarLabel(usage: window cost 12.4, latest expires in 170 s, ttl 5m)` → `("$12 · 3m", .normal)`; same with 50 s → `("$12 · 1m", .warning)`; expired → `"$12"`; `ttl 1h`, 1200 s left → `"$12 · 20m"`, `.normal`; with `LiveLimits(fiveHourPercent: 62 …)` → `"62% · 3m"`; empty fixture → `"—"`.
- [ ] **Step 2: Run** `cd apps/macos && swift test` → FAIL.
- [ ] **Step 3: Implement** `Models.swift` (`JSONDecoder` with ISO-8601 dates incl. fractional seconds) and `Label.swift`.
- [ ] **Step 4: Run** `swift test` → PASS.
- [ ] **Step 5: Commit** `feat(macos): JSON models and menu bar label`

### Task 5 (B2): running the CLI

**Files:**
- Create: `apps/macos/Sources/TokleakBarCore/CLI.swift`, `PathResolver.swift`
- Test: `apps/macos/Tests/TokleakBarCoreTests/CLITests.swift`

**Interfaces:**
- Produces:
  - `enum CLIError: Error { case notFound, timeout, failed(code: Int32, stderr: String), badJSON(String) }`
  - `struct ToolPaths { tokleak: String?; node: String?; npx: String? }`
  - `func parseCommandV(_ output: String) -> ToolPaths` (parses `command -v tokleak node npx` output lines)
  - `final class PathResolver { init(shell: String = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh", override: String?); func resolve() async -> ToolPaths }` (runs `$SHELL -lc 'command -v tokleak node npx'` once, caches; `override` wins)
  - `protocol CommandRunner { func run(_ argv: [String], timeout: TimeInterval) async throws -> Data }` with `ProcessRunner` (Process + pipes, kills on timeout)
  - `final class TokleakCLI { init(paths: ToolPaths, runner: CommandRunner, pinnedVersion: String); func usage() async throws -> UsageReport; func guardStatus() async throws -> GuardStatusReport; func gain() async throws -> GainReport; func report24h() async throws -> WasteReport; func configSet(_ key: String, _ value: String) async throws; func installGuards() async throws }` — uses `tokleak` if found, else `npx -y tokleak@<pinnedVersion>`, else throws `.notFound`. Timeout 10 s per call.

- [ ] **Step 1: Write the failing tests:** `parseCommandV("/opt/homebrew/bin/tokleak\n/usr/local/bin/node\n")` gives tokleak and node, npx nil; a fake `CommandRunner` returning `usage.json` → `usage()` decodes; with `ToolPaths(nil, nil, nil)` → throws `.notFound`; with only npx → first argv is `[npx, "-y", "tokleak@0.8.0", "usage", "--json"]`; a runner that throws `.timeout` propagates it; invalid JSON → `.badJSON`.
- [ ] **Step 2: Run** `swift test` → FAIL.
- [ ] **Step 3: Implement** both files.
- [ ] **Step 4: Run** `swift test` → PASS.
- [ ] **Step 5: Commit** `feat(macos): run the tokleak CLI`

### Task 6 (B3): the app (menu bar, popover, guards, settings, refresh)

**Files:**
- Create: `apps/macos/Sources/TokleakBarCore/Store.swift` (refresh logic, testable)
- Create: `apps/macos/Sources/TokleakBar/App.swift`, `Popover.swift`, `GuardsView.swift`, `SettingsView.swift`
- Test: `apps/macos/Tests/TokleakBarCoreTests/StoreTests.swift`

**Interfaces:**
- Consumes: `TokleakCLI` (B2), `menuBarLabel` (B1), `LimitsSource` (B4 adds the live one; until then only the estimate).
- Produces: `@MainActor final class Store: ObservableObject { @Published usage, guards, gain, report, live: LiveLimits?, lastError: String?; func refreshLabel() async; func refreshPopover(force: Bool) async; func setGuard(_ id: String, enabled: Bool) async; func setThreshold(_ key: String, _ value: String) async }`

Behavior: label refresh every 30 s (`Timer`), paused on `NSWorkspace.screensDidSleepNotification` / `sessionDidResignActive`, resumed on wake; the cache countdown re-renders every 15 s from the last `UsageReport` without calling the CLI. Popover data (report 24h, gain) fetched on open, cached 5 min. On error the last good values stay and `lastError` is set (the popover shows it greyed). Guards panel: four toggles and threshold fields mapped to `guards.<id>.enabled` / their numeric keys; if `guards.user.hooks` is empty, one "Install guards" button (`installGuards()` runs `guard install --statusline`); footer "Changes apply to new Claude Code sessions." Settings: tokleak path override, plan picker (`plan.id`, `plan.budgetUsd` for custom), live limits toggle (stored in `UserDefaults`, default false). "Open full report" writes a temp `.command` file that runs `tokleak` and opens it with `open -a Terminal`. `Info.plist`: `LSUIElement = true`.

- [ ] **Step 1: Write the failing tests** with a fake CLI: `refreshLabel()` success sets `usage`; a failing call keeps the old `usage` and sets `lastError`; `refreshPopover(force: false)` twice within 5 min calls the CLI once; `setGuard("trim", enabled: false)` calls `configSet("guards.trim.enabled", "false")`; CLI `.notFound` sets `lastError` to `"tokleak not found"` and stops the 30 s timer from retrying more than once per minute.
- [ ] **Step 2: Run** `swift test` → FAIL.
- [ ] **Step 3: Implement** `Store.swift`, then the views (layout per the popover sketch in the spec).
- [ ] **Step 4: Run** `swift test && swift build -c release` → PASS; `swift run TokleakBar` shows the item in the menu bar with real data (manual check, screenshot attached to the PR).
- [ ] **Step 5: Commit** `feat(macos): menu bar app`

### Task 7 (B4): live plan limits (opt-in)

**Files:**
- Create: `apps/macos/Sources/TokleakBarCore/Limits.swift`
- Test: `apps/macos/Tests/TokleakBarCoreTests/LimitsTests.swift`

**Interfaces:**
- Produces:
  - `protocol LimitsSource { func fetch() async throws -> LiveLimits }`
  - `protocol TokenProvider { func accessToken() throws -> String }` with `KeychainTokenProvider` (read-only `SecItemCopyMatching`)
  - `protocol HTTPClient { func get(_ url: URL, headers: [String: String]) async throws -> (Data, Int) }`
  - `final class LiveClaudeLimits: LimitsSource { init(tokens: TokenProvider, http: HTTPClient) }`
  - `func parseLimits(_ data: Data) throws -> LiveLimits`
  - Store uses it only when the setting is on, at most once per 5 min and only while the screen is awake; on any error sets `live = nil` and `lastError` to a reason without the token.

- [ ] **Step 1: Confirm the source on this Mac** without exposing the secret: `security find-generic-password -s "Claude Code-credentials"` (attributes only, **never `-w`**) shows the item exists; read the endpoint URL, headers and response fields from CodexBar's source (github.com/steipete/CodexBar) and save a sample response with the numbers kept and anything token-like removed as `Fixtures/limits.json`. If either cannot be confirmed, stop: skip this task, leave the setting hidden, and note it in the PR.
- [ ] **Step 2: Write the failing tests:** `parseLimits(limits.json)` gives the two percents and reset dates; HTTP 401 → throws, Store falls back with `lastError` containing `"live limits unavailable"`; the thrown error's description never contains the fake token string `"sk-test-SECRET"`; with the setting off, `fetch()` is never called; two refreshes 1 min apart call `fetch()` once.
- [ ] **Step 3: Run** `swift test` → FAIL.
- [ ] **Step 4: Implement** `Limits.swift` and the Store hook.
- [ ] **Step 5: Run** `swift test` → PASS.
- [ ] **Step 6: Commit** `feat(macos): opt-in live plan limits`

### Task 8 (B5): build script and docs

**Files:**
- Create: `apps/macos/build.sh`, `apps/macos/Info.plist`, `apps/macos/README.md`
- Modify: `README.md` (short "macOS menu bar app" section linking `apps/macos/README.md`), `CHANGELOG.md`

**Interfaces:**
- Produces: `apps/macos/build.sh <version>` → `apps/macos/dist/TokleakBar.app` and `apps/macos/dist/tokleak-macos-<version>.zip`; the version is written into `Info.plist` (`CFBundleShortVersionString`) and used as the npx pin.

- [ ] **Step 1: Write** `build.sh` (`swift build -c release`, assemble `.app/Contents/{MacOS,Info.plist}`, `ditto -c -k --keepParent`).
- [ ] **Step 2: Run** `apps/macos/build.sh 0.8.0 && open apps/macos/dist/TokleakBar.app` → item appears; zip exists.
- [ ] **Step 3: Write** `apps/macos/README.md`: requirements (macOS 13+, Node 22+, tokleak), install (unzip, right-click → Open), what the bar shows, live limits (off by default, what it reads and sends, how to turn off), Windows/Linux via `docs/JSON.md`.
- [ ] **Step 4: Commit** `docs(macos): build script and README`

> Checkpoint: owner approves before attaching the zip to a GitHub release.
