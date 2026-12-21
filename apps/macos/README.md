# tokleak for the macOS menu bar

A small menu bar app on top of the `tokleak` CLI. It shows what the current 5-hour window has cost,
how long your Claude Code prompt cache stays warm, where tokens went in the last 24 hours, and lets
you switch guards on and off without editing files.

```
$12 · 3m        window cost · cache warm for 3 more minutes
62% · 3m        same, with real plan limits turned on
```

The cache part turns orange in the last fifth of its lifetime and disappears once it has expired
(the next prompt then re-writes the whole context).

## Requirements

- macOS 13 or later
- Node 22 or later
- `tokleak` installed globally (`npm i -g tokleak`). Without it the app falls back to
  `npx tokleak@<app version>`, which works but is slower.

## Install

1. Download `tokleak-macos-<version>.zip` from the GitHub release and unzip it.
2. Move `TokleakBar.app` to Applications.
3. The app is not notarized: the first time, right-click it and choose **Open**, then **Open** again.

To start it at login, add it under System Settings → General → Login Items.

## What it shows

- **Menu bar:** cost of the current 5-hour window and how long the latest session's cache stays warm.
  Refreshed every 30 seconds, paused while the screen sleeps.
- **Popover:** window and 7-day cost, the last 24 hours' cost and avoidable share, the top waste
  patterns, what the guards saved, guard switches and thresholds, and a button that opens the full
  report in Terminal.
- **Settings:** the path to `tokleak` if the app cannot find it (it checks your login and interactive
  shell, nvm, volta and Homebrew), an optional 5-hour budget (Anthropic does not publish plan limits
  in dollars, so a percentage needs a budget you choose), and live limits.

Guard changes are written with `tokleak config set` and apply to new Claude Code sessions.

## Live plan limits (off by default)

When you turn on **Show real plan limits**, the app:

- reads Claude Code's sign-in from the Keychain item `Claude Code-credentials` (read only; macOS asks
  you once to allow it),
- sends one request to `https://api.anthropic.com/api/oauth/usage` at most every 5 minutes, the same
  undocumented endpoint Claude Code's `/usage` reads,
- shows the 5-hour and weekly percentages and when they reset.

The token is never saved, logged, refreshed or sent anywhere else. If it has expired, open Claude Code
to renew it. If the request fails, the app says so and goes back to the estimate. Turn the switch off
to stop the requests. The `tokleak` CLI itself never makes network requests.

## Build from source

```sh
cd apps/macos
swift test
./build.sh 0.8.0     # dist/TokleakBar.app and dist/tokleak-macos-0.8.0.zip
```

## Other platforms

The app only reads the CLI's JSON output, documented in [docs/JSON.md](../../docs/JSON.md). A Windows
or Linux tray app can be built the same way; contributions are welcome.
