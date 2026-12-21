# Guards, doctor and gain (Claude Code)

[← back to README](../README.md)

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
