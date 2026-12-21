import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { claudeHome, discoverClaudeSessions, parseClaudeSession } from './adapters/claude';
import { codexHome } from './adapters/codex';
import { analyze } from './analyze';
import type { Io } from './cli';
import { parseDuration, VERSION } from './cli';
import { prescribe, renderDoctor } from './doctor';
import { compareWindows, guardGains, installedAt, renderGain, type GainReport } from './gain';
import { fmtTokens } from './detectors/types';
import { readStdinJson, runHookSafely } from './guard/hook';
import { defaultBaseCommand, guardStatus, installGuards, settingsPath, uninstallGuards } from './guard/install';
import { BackupSet, loadConfig, readEvents, saveConfig, tokleakHome, undoLatest } from './guard/store';
import { readSessionTail } from './guard/tail';
import { CONFIG_KEYS, setConfigValue } from './config';
import { loadSessions } from './load';
import { renderStatusline } from './statusline';
import { buildUsageFromPoints, dedupeSummaries, usagePoints } from './usage';
import { cachedSummaries } from './usageCache';
import { createHash } from 'node:crypto';

export const SUBCOMMANDS = ['hook', 'statusline', 'guard', 'doctor', 'gain', 'config', 'usage'] as const;

const GUARD_HELP = `Usage
  tokleak guard install [--project] [--statusline] [--command <cmd>]
  tokleak guard uninstall [--project]
  tokleak guard status

The resume guard holds the first prompt after a session's prompt cache expired, once, and shows
what sending it would cost (re-writing the whole context). Send the prompt again to continue.

Options
  --project          write .claude/settings.json in this directory instead of the user settings
  --statusline       also set the status line to \`tokleak statusline\` (an existing one is kept)
  --command <cmd>    how Claude Code should call tokleak (default: this install, or a pinned npx)
  --claude-dir <dir> Claude Code config dir (default: $CLAUDE_CONFIG_DIR or ~/.claude)

Thresholds live in ${'~/.tokleak/config.json'}: {"guards":{"resume":{"enabled":true,"minUsd":1}}}
`;

const DOCTOR_HELP = `Usage
  tokleak doctor [--since 30d] [--apply [--yes]] [--undo]

Reads your recent sessions (all projects), then proposes setup changes for the waste it found:
the resume guard, idle compaction, the status line, and agent rules in CLAUDE.md / AGENTS.md.

Options
  --apply            make the proposed changes (asks first; files are backed up)
  --yes              do not ask (for scripts)
  --undo             restore the files changed by the last --apply or guard install
  --since <dur>      sessions to read (default 30d)
  --claude-dir <dir> Claude Code config dir
  --codex-dir <dir>  Codex home
`;

const defaultConfirm = async (question: string): Promise<boolean> => {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
};

export async function runSubcommand(cmd: string, argv: string[], io: Io): Promise<number> {
  switch (cmd) {
    case 'hook':
      return hookCmd(argv, io);
    case 'statusline':
      return statuslineCmd(io);
    case 'guard':
      return guardCmd(argv, io);
    case 'doctor':
      return doctorCmd(argv, io);
    case 'gain':
      return gainCmd(argv, io);
    case 'config':
      return configCmd(argv, io);
    case 'usage':
      return usageCmd(argv, io);
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

/** Called by Claude Code. Never fails: errors and timeouts mean "no decision". */
async function hookCmd(argv: string[], io: Io): Promise<number> {
  const event = argv[0] ?? '';
  const result = await runHookSafely(event, () => readStdinJson(io.stdin ?? process.stdin), {}, 2000, (e) =>
    io.err(`tokleak hook ${event}: ${e instanceof Error ? e.message : String(e)}\n`),
  );
  if (result) io.out(`${JSON.stringify(result)}\n`);
  return 0;
}

async function statuslineCmd(io: Io): Promise<number> {
  try {
    const input = await readStdinJson(io.stdin ?? process.stdin);
    io.out(`${input ? await renderStatusline(input, { color: !process.env.NO_COLOR }) : 'tokleak'}\n`);
  } catch {
    io.out('tokleak\n');
  }
  return 0;
}

async function guardCmd(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      project: { type: 'boolean', default: false },
      statusline: { type: 'boolean', default: false },
      command: { type: 'string' },
      'claude-dir': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const action = positionals[0];
  if (values.help || !action) {
    io.out(GUARD_HELP);
    return action || values.help ? 0 : 1;
  }
  const claudeDir = values['claude-dir'] ?? claudeHome();
  const file = settingsPath(values.project ? 'project' : 'user', claudeDir, io.cwd);

  if (action === 'install') {
    const base = values.command ?? defaultBaseCommand(VERSION);
    const backups = new BackupSet();
    const r = await installGuards(file, { base, statusline: values.statusline, backups });
    io.out(`Guards installed in ${r.file} (${r.hooks.join(', ')} hooks).\n`);
    if (r.statusline === 'added') io.out('Status line set to `tokleak statusline`.\n');
    if (r.statusline === 'kept-existing') io.out('Kept your existing status line; see the README to combine it with tokleak.\n');
    io.out(`Hooks run: ${base} hook <event>\nBackup: ${backups.dir}\nRestart Claude Code sessions (or open /hooks) to load the hooks.\n`);
    return 0;
  }
  if (action === 'uninstall') {
    const removed = await uninstallGuards(file, new BackupSet());
    io.out(removed ? `Removed tokleak hooks from ${file}.\n` : `No tokleak hooks in ${file}.\n`);
    return 0;
  }
  if (action === 'status') {
    const config = await loadConfig();
    if (values.json) {
      const user = await guardStatus(settingsPath('user', claudeDir, io.cwd));
      const interventions = (await readEvents()).length;
      io.out(`${JSON.stringify({ schema: 1, version: VERSION, user, config, interventions }, null, 2)}\n`);
      return 0;
    }
    for (const scope of ['user', 'project'] as const) {
      const s = await guardStatus(settingsPath(scope, claudeDir, io.cwd));
      const hooks = s.hooks.length ? `hooks: ${s.hooks.join(', ')}` : 'no tokleak hooks';
      io.out(`${scope.padEnd(8)} ${s.file}\n         ${hooks}${s.statusline ? ', status line' : ''}\n`);
    }
    const r = config.guards.resume;
    io.out(`resume guard: ${r.enabled ? 'enabled' : 'disabled'}, holds prompts that would re-write ≥ $${r.minUsd} of context\n`);
    const events = await readEvents();
    io.out(`interventions: ${events.length}\n`);
    const of = (g: string) => events.filter((e) => e.guard === g);
    const held = of('resume');
    if (held.length) io.out(`  resume  ${held.length} prompts held (~$${held.reduce((a, e) => a + (e.usd ?? 0), 0).toFixed(2)} of cache writes)\n`);
    const kTok = (es: typeof events) => fmtTokens(es.reduce((a, e) => a + e.tokens, 0));
    if (of('trim').length) io.out(`  trim    ${of('trim').length} outputs trimmed (${kTok(of('trim'))} tokens kept out of context)\n`);
    if (of('reread').length) io.out(`  reread  ${of('reread').length} re-reads stopped (${kTok(of('reread'))} tokens)\n`);
    if (of('retry').length) io.out(`  retry   ${of('retry').length} repeated failures flagged\n`);
    io.out(`data: ${tokleakHome()}\n`);
    return 0;
  }
  throw new Error(`Unknown guard action: ${action} (use install, uninstall or status)`);
}

async function doctorCmd(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      apply: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      undo: { type: 'boolean', default: false },
      since: { type: 'string', default: '30d' },
      'claude-dir': { type: 'string' },
      'codex-dir': { type: 'string' },
      command: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    io.out(DOCTOR_HELP);
    return 0;
  }
  if (values.undo) {
    const restored = await undoLatest();
    io.out(restored ? `Restored:\n${restored.map((f) => `  ${f}\n`).join('')}` : 'Nothing to undo.\n');
    return 0;
  }

  const claudeDir = values['claude-dir'] ?? claudeHome();
  const codexDir = values['codex-dir'] ?? codexHome();
  const sinceMs = parseDuration(values.since);
  const sessions = await loadSessions({ agent: 'all', sinceMs, claudeDir, codexDir });
  const report = analyze(sessions);
  const days = Math.round(sinceMs / 86_400_000);
  const usesCodex = report.sessions.some((s) => s.agent === 'codex');
  const input = {
    report,
    settings: await guardStatus(settingsPath('user', claudeDir, io.cwd)),
    base: values.command ?? defaultBaseCommand(VERSION),
    claudeRules: join(claudeDir, 'CLAUDE.md'),
    ...(usesCodex ? { codexRules: join(codexDir, 'AGENTS.md') } : {}),
    days,
  };
  const items = prescribe(input);
  io.out(renderDoctor(items, input));
  if (!values.apply) return 0;

  const todo = items.filter((p) => p.apply);
  if (!todo.length) return 0;
  const ok = values.yes || (await (io.confirm ?? defaultConfirm)(`Apply ${todo.length} change${todo.length > 1 ? 's' : ''}?`));
  if (!ok) {
    io.err('Nothing changed. (Non-interactive? Add --yes.)\n');
    return 1;
  }
  const backups = new BackupSet();
  for (const p of todo) {
    await p.apply!(backups);
    io.out(`✓ ${p.title}\n`);
  }
  io.out(`Backups: ${backups.dir}\nUndo with: tokleak doctor --undo\n`);
  return 0;
}

const GAIN_HELP = `Usage
  tokleak gain [--since 30d] [--json]

Shows what the guards did and an estimate of what each saved, then compares avoidable cost per
session before and after the guards were installed (two windows of equal length).

Options
  --since <dur>      longest window on each side of the install date (default 30d)
  --json             machine-readable output
  --claude-dir <dir> Claude Code config dir
  --codex-dir <dir>  Codex home
`;

async function gainCmd(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      since: { type: 'string', default: '30d' },
      json: { type: 'boolean', default: false },
      'claude-dir': { type: 'string' },
      'codex-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    io.out(GAIN_HELP);
    return 0;
  }
  const now = Date.now();
  const events = await readEvents();
  const installed = await installedAt(events);
  const report: GainReport = { guards: [] };
  if (installed !== undefined) {
    report.installedAt = installed;
    const windowMs = Math.min(parseDuration(values.since), Math.max(now - installed, 3_600_000));
    // Sessions from the start of the "before" window; file mtimes are the filter, so this is a superset.
    const sessions = await loadSessions({
      agent: 'all',
      sinceMs: now - (installed - windowMs),
      claudeDir: values['claude-dir'] ?? claudeHome(),
      codexDir: values['codex-dir'] ?? codexHome(),
    });
    report.guards = guardGains(events.filter((e) => Date.parse(e.ts) >= installed - windowMs), sessions);
    report.comparison = compareWindows(sessions, installed, windowMs);
  }
  if (values.json) io.out(`${JSON.stringify({ schema: 1, version: VERSION, ...report }, null, 2)}\n`);
  else io.out(renderGain(report, now));
  return 0;
}

const CONFIG_HELP = `Usage
  tokleak config get [--json]
  tokleak config set <key> <value>

Reads or changes ~/.tokleak/config.json. Keys:
${CONFIG_KEYS.map((k) => `  ${k}`).join('\n')}
`;

async function configCmd(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } },
  });
  const [action, key, value] = positionals;
  if (values.help || !action) {
    io.out(CONFIG_HELP);
    return 0;
  }
  const config = await loadConfig();
  if (action === 'get') {
    io.out(values.json ? `${JSON.stringify({ schema: 1, version: VERSION, config }, null, 2)}\n` : `${JSON.stringify(config, null, 2)}\n`);
    return 0;
  }
  if (action === 'set') {
    if (key === undefined || value === undefined) {
      io.err('Usage: tokleak config set <key> <value>\n');
      return 1;
    }
    let next;
    try {
      next = setConfigValue(config, key, value);
    } catch (e) {
      io.err(`${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
    await saveConfig(next);
    io.out(`${key} = ${value}\n`);
    return 0;
  }
  io.err(`Unknown config action: ${action} (use get or set)\n`);
  return 1;
}

const USAGE_HELP = `Usage
  tokleak usage [--json] [--claude-dir <dir>]

Claude Code usage in the current 5-hour window and the last 7 days (all projects, subagents
included), and how long the latest session's prompt cache stays warm. An estimate from local
transcripts, for UIs such as the macOS menu bar app. See docs/JSON.md.
`;

/** "Now" for usage: TOKLEAK_NOW (ISO or ms) lets tests pin the clock. */
function usageNow(): number {
  const v = process.env.TOKLEAK_NOW;
  if (!v) return Date.now();
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  return Number.isFinite(n) ? n : Date.now();
}

async function usageCmd(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      json: { type: 'boolean', default: false },
      'claude-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    io.out(USAGE_HELP);
    return 0;
  }
  const now = usageNow();
  const claudeDir = values['claude-dir'] ?? claudeHome();
  const files = await discoverClaudeSessions(claudeDir, { sinceMs: now - 7 * 86_400_000 });
  // One cache per Claude dir, so tests and other dirs never share entries.
  const cacheFile = join(tokleakHome(), 'cache', `usage-${createHash('sha1').update(claudeDir).digest('hex').slice(0, 12)}.json`);
  const summaries = await cachedSummaries(files, cacheFile, async (file, parentId) => {
    const s = await parseClaudeSession(file, parentId);
    return {
      sessionId: s.id,
      ...(s.startedAt ? { startedAt: s.startedAt } : {}),
      ...(s.project ? { project: s.project } : {}),
      points: usagePoints([s]),
    };
  });
  let latest: Parameters<typeof buildUsageFromPoints>[1] = null;
  const mains = files.filter((f) => !f.parentId).sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const f of mains) {
    const tail = await readSessionTail(f.file).catch(() => undefined);
    const s = summaries.get(f.file);
    if (tail && s) {
      latest = { sessionId: s.sessionId, ...(s.project ? { project: s.project } : {}), tail };
      break;
    }
  }
  const points = dedupeSummaries([...summaries.values()]);
  const report = buildUsageFromPoints(points, latest, (await loadConfig()).plan, now);
  if (values.json) {
    io.out(`${JSON.stringify({ version: VERSION, ...report }, null, 2)}\n`);
    return 0;
  }
  const w = report.window;
  io.out(w ? `5h window ${w.start.slice(11, 16)}–${w.end.slice(11, 16)} UTC: $${w.costUsd.toFixed(2)} (${w.requests} requests)\n` : 'No open 5-hour window.\n');
  io.out(`Last 7 days: $${report.week.costUsd.toFixed(2)} (${report.week.requests} requests)\n`);
  const l = report.latest;
  if (l) io.out(`Latest session cache: ${l.cacheSecondsLeft > 0 ? `${Math.ceil(l.cacheSecondsLeft / 60)}m left (${l.ttl})` : 'expired'}\n`);
  return 0;
}
